const express = require('express');
const multer = require('multer');
const path = require('path');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const { GoogleGenAI, Modality } = require('@google/genai');
const User = require('../models/User');
const Organization = require('../models/Organization');
const PlatformConfig = require('../models/PlatformConfig');
const Friend = require('../models/Friend');
const { isAuthenticated } = require('../middleware/permissions');
const { uploadPortrait, uploadPortraitFromBase64 } = require('../services/cloudinaryService');
const { fetchLeaderboardPage } = require('../services/rpService');

const router = express.Router();
const upload = multer({ dest: path.join(__dirname, '../uploads/') });

// Lifetime cap on AI-assisted generations per player. Shared across
// refine-biography, refine-text, and generate-portrait. Enforced via an
// atomic reserve-then-use pattern: we $inc the counter with a $lt guard
// before calling Gemini, and roll it back on failure.
const AI_LIFETIME_LIMIT = 3;

const AI_LIMIT_MESSAGE = "You have exhausted your AI token limits (3 per lifetime).";

async function reserveAiCredit(userId) {
  return User.findOneAndUpdate(
    { _id: userId, ai_generations_used: { $lt: AI_LIFETIME_LIMIT } },
    { $inc: { ai_generations_used: 1 } },
    { new: true }
  );
}

async function refundAiCredit(userId) {
  try {
    await User.findByIdAndUpdate(userId, { $inc: { ai_generations_used: -1 } });
  } catch (e) {
    console.error('[AI credit refund] failed:', e.message);
  }
}

function sendAiLimitExhausted(res) {
  return res.status(429).json({
    error: 'AI_LIMIT_EXHAUSTED',
    limit: AI_LIFETIME_LIMIT,
    message: AI_LIMIT_MESSAGE,
  });
}

router.get('/leaderboard', isAuthenticated, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const perPage = parseInt(req.query.per_page) || 20;
    const data = await fetchLeaderboardPage(page, perPage);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const VOICE_RANGES = {
  highpass:       [200,   500   ],
  lowpass:        [2500,  4000  ],
  resonance_freq: [1000,  2000  ],
  resonance_q:    [1.5,   4.5   ],
  distortion:     [5,     30    ],
  static_level:   [0.003, 0.012 ],
  pitch_shift:    [-1.5,  1.5   ],
  bit_crush:      [10,    16    ],
};

router.get('/voice-profile', isAuthenticated, async (req, res) => {
  try {
    const vp = req.user.voice_profile || {};
    // Check only the core 6 fields — pitch_shift and bit_crush have non-null
    // schema defaults so including them would suppress needs_generation for
    // users who haven't set a voice profile yet.
    const coreFields = ['highpass', 'lowpass', 'resonance_freq', 'resonance_q', 'distortion', 'static_level'];
    const allNull = coreFields.every(f => vp[f] == null);
    if (allNull) return res.json({ needs_generation: true });
    res.json(vp);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/voice-profile', isAuthenticated, async (req, res) => {
  try {
    const fields = ['highpass', 'lowpass', 'resonance_freq', 'resonance_q', 'distortion', 'static_level', 'pitch_shift', 'bit_crush'];
    const updates = {};
    for (const f of fields) {
      const val = req.body[f];
      if (val == null) continue;
      const n = Number(val);
      if (isNaN(n)) return res.status(400).json({ error: `${f} must be a number` });
      const [min, max] = VOICE_RANGES[f];
      if (n < min || n > max) return res.status(400).json({ error: `${f} out of range (${min}–${max})` });
      updates[`voice_profile.${f}`] = n;
    }

    // ptt_key is a string preference (single character), not a number in a range
    if (req.body.ptt_key != null) {
      const k = String(req.body.ptt_key);
      if (k.length === 0 || k.length > 32) {
        return res.status(400).json({ error: 'ptt_key must be 1–32 characters' });
      }
      updates['voice_profile.ptt_key'] = k;
    }

    // v0.9+ Command tuner persistence. Each field is a thin pass-through
    // under voice_profile for compat with existing clients that only know
    // the ptt_key field. Setting any to null clears it.
    const COMMAND_FIELDS = [
      'command_ptt_key', 'command_label', 'command_frequency',
      'command_volume', 'command_pan', 'command_locked',
    ];
    for (const f of COMMAND_FIELDS) {
      if (!(f in req.body)) continue;
      const v = req.body[f];
      if (v === null) {
        updates[`voice_profile.${f}`] = null;
      } else if (f === 'command_volume' || f === 'command_pan') {
        const n = Number(v);
        if (!Number.isFinite(n)) return res.status(400).json({ error: `${f} must be a number` });
        updates[`voice_profile.${f}`] = n;
      } else if (f === 'command_locked') {
        updates[`voice_profile.${f}`] = !!v;
      } else {
        const s = String(v);
        if (s.length > 64) return res.status(400).json({ error: `${f} too long` });
        updates[`voice_profile.${f}`] = s;
      }
    }

    const user = await User.findByIdAndUpdate(req.user._id, { $set: updates }, { new: true });
    res.json(user.voice_profile);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/users/directory — paginated registry browse / predictive search
// for the Friends panel's Everyone tab and the "Find a player" box. Never
// returns the full registry; the client always pages or searches.
//
// Query: q (optional search), limit (default 50, cap 100), offset (default 0).
// Sorts A→Z by display name. When q is given, ranks starts-with first, then
// contains, then alphabetical within each group.
//
// Caller is excluded. `relation` is derived from the Friend model and is one
// of: 'friend' | 'pending_out' | 'pending_in' | 'none'. `online` is derived
// from the socket-manager presence set (global room).
router.get('/directory', isAuthenticated, async (req, res) => {
  try {
    const meId = req.user._id;
    const meStr = String(meId);

    const qRaw = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const q = qRaw.toLowerCase();

    let limit = parseInt(req.query.limit, 10);
    if (!Number.isFinite(limit) || limit <= 0) limit = 50;
    if (limit > 100) limit = 100;
    let offset = parseInt(req.query.offset, 10);
    if (!Number.isFinite(offset) || offset < 0) offset = 0;

    // Total always reflects "every registered player except me" — unaffected by q.
    const total = await User.countDocuments({ _id: { $ne: meId } });

    // Pull the field set needed to rank + shape. We page in-memory after an
    // index-friendly case-insensitive name sort. Scale note: users are
    // small docs and the registry size here is in the low thousands at
    // most for the foreseeable future, so a single collation-sorted
    // find is fine. If this ever bites, a text index + aggregation
    // replacement is straightforward.
    const filter = { _id: { $ne: meId } };
    if (q) {
      const esc = qRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { citizen_name: { $regex: esc, $options: 'i' } },
        { username:     { $regex: esc, $options: 'i' } },
      ];
    }

    const all = await User.find(filter)
      .select('citizen_name username avatar discord_avatar_hash org_id')
      .populate('org_id', 'name')
      .collation({ locale: 'en', strength: 2 })
      .sort({ citizen_name: 1, username: 1 })
      .lean();

    // Rank starts-with-q first, then contains-q, then A→Z. When no query,
    // the DB sort already has them A→Z; rank buckets stay at 2 for all.
    const displayName = (u) => u.citizen_name || u.username || 'Unknown';
    const rank = (u) => {
      if (!q) return 2;
      const n = displayName(u).toLowerCase();
      if (n.startsWith(q)) return 0;
      if (n.includes(q))   return 1;
      return 2;
    };
    const sorted = all
      .map(u => ({ u, r: rank(u), n: displayName(u) }))
      .sort((x, y) => (x.r - y.r) || x.n.localeCompare(y.n, undefined, { sensitivity: 'base' }));

    const matched = sorted.length;
    const page = sorted.slice(offset, offset + limit).map(x => x.u);

    // Relations: single query covering every id in this page.
    const pageIds = page.map(u => u._id);
    const relRows = await Friend.find({
      $or: [
        { a: meId, b: { $in: pageIds } },
        { b: meId, a: { $in: pageIds } },
      ],
    }).lean();
    const relByUser = new Map();
    for (const row of relRows) {
      const otherId = String(row.a) === meStr ? String(row.b) : String(row.a);
      if (row.status === 'accepted') {
        relByUser.set(otherId, 'friend');
      } else if (row.status === 'pending') {
        relByUser.set(otherId, String(row.requester) === meStr ? 'pending_out' : 'pending_in');
      }
    }

    // Live online derived from sockets in the global room.
    const io = req.app.get('io');
    let onlineSet = new Set();
    try {
      if (io) {
        const sockets = await io.in('global').fetchSockets();
        onlineSet = new Set(sockets.map(s => String(s.userId)));
      }
    } catch {}

    const users = page.map(u => {
      const uid = String(u._id);
      return {
        id: uid,
        name: displayName(u),
        handle: u.username || '',
        avatar: u.avatar || null,
        org: u.org_id?.name || null,
        online: onlineSet.has(uid),
        relation: relByUser.get(uid) || 'none',
      };
    });

    res.json({ total, matched: q ? matched : total, users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).populate('org_id');
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', isAuthenticated, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id && !req.user.is_platform_owner) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const allowed = ['citizen_name', 'place_of_birth', 'citizenship', 'biography', 'profile_url', 'is_freelancer'];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    const user = await User.findByIdAndUpdate(req.params.id, updates, { new: true });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/portrait', isAuthenticated, upload.single('portrait'), async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id && !req.user.is_platform_owner) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const url = await uploadPortrait(req.params.id, req.file.path);
    await User.findByIdAndUpdate(req.params.id, { avatar: url });
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/complete-onboarding', isAuthenticated, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const config = await PlatformConfig.findOne();
    const startRank = config ? config.rp_ranks[0] : null;
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { onboarding_complete: true, rp_rank: startRank },
      { new: true }
    );
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/onboarding', isAuthenticated, async (req, res) => {
  try {
    if (req.user.onboarding_complete) {
      return res.status(400).json({ error: 'Already onboarded' });
    }

    const { citizen_name, place_of_birth, citizenship, biography, portrait_url, org_invite_code } = req.body;

    const config = await PlatformConfig.findOne();
    const startRank = config ? config.rp_ranks[0] : null;

    const updates = {
      citizen_name,
      place_of_birth,
      citizenship,
      biography,
      onboarding_complete: true,
      rp_rank: startRank,
    };

    if (portrait_url) updates.avatar = portrait_url;

    if (org_invite_code) {
      const org = await Organization.findOne({ invite_code: org_invite_code.toUpperCase() });
      if (!org) return res.status(400).json({ error: 'Invalid invite code' });
      updates.org_id = org._id;
      updates.is_freelancer = false;
      await Organization.findByIdAndUpdate(org._id, { $inc: { member_count: 1 } });
    } else {
      updates.org_id = null;
      updates.is_freelancer = true;
    }

    const user = await User.findByIdAndUpdate(req.user._id, updates, { new: true });

    const token = jwt.sign(
      { id: user._id, discord_id: user.discord_id, username: user.username, onboarding_complete: true },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({ user, token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/refine-biography', isAuthenticated, async (req, res) => {
  const { raw_biography } = req.body;
  if (!raw_biography) return res.status(400).json({ error: 'raw_biography required' });

  const reserved = await reserveAiCredit(req.user._id);
  if (!reserved) return sendAiLimitExhausted(res);

  try {
    const systemPrompt = `Using the player's provided description of their character, generate a professional, stylistically sound, and grammatically complete two-sentence biography written for a science fiction futuristic context. The biography should feel grounded in the Star Citizen universe — referencing UEE society, space travel, corporate planets, frontier life, or other relevant lore where appropriate. Do not invent specific named events or characters not mentioned by the player. Do not use em dashes or colons. Return only the biography text, no preamble, no labels.`;

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const geminiRes = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: systemPrompt + '\n\nCharacter description: ' + raw_biography }] }],
    });

    const refined_biography = geminiRes.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!refined_biography) throw new Error('No text returned from Gemini');

    res.json({ refined_biography });
  } catch (err) {
    await refundAiCredit(req.user._id);
    console.error('[Refine Biography] Gemini error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.error?.message || err.message });
  }
});

router.post('/refine-text', isAuthenticated, async (req, res) => {
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'text required' });

  const reserved = await reserveAiCredit(req.user._id);
  if (!reserved) return sendAiLimitExhausted(res);

  try {
    const systemPrompt = `Rewrite the player's source text as a short, grounded prose narrative set in the Star Citizen universe (UEE era, independent operators, frontier shipping). Tighten the language. Fix grammar, flow, and tense. Keep every concrete fact the player wrote; do not invent specific events, people, dates, affiliations, or ship histories they did not mention. You may thread in canonical Star Citizen lore — real systems, planets, moons, cities, orbital stations, jump points, and well-established historical touchstones (UEE formation, the Messers, the Vanduul conflict, Advocacy enforcement, mining and cargo routes, corporate planets, etc.) — when it adds texture that fits what the player wrote. Lean on real locations the player could plausibly have passed through rather than inventing fictional ones. Stay reasonably close to the source length; a touch of expansion is fine if it earns its space with lore, but do not pad. No ellipses. No em dashes. No colons. Return only the rewritten narrative, no preamble, no labels.`;

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const geminiRes = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: systemPrompt + '\n\nSource text: ' + text }] }],
    });

    const refined_text = geminiRes.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!refined_text) throw new Error('No text returned from Gemini');

    res.json({ refined_text });
  } catch (err) {
    await refundAiCredit(req.user._id);
    console.error('[Refine Text] Gemini error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.error?.message || err.message });
  }
});

router.post('/generate-portrait', isAuthenticated, async (req, res) => {
  const { description } = req.body;
  if (!description) return res.status(400).json({ error: 'description required' });

  const reserved = await reserveAiCredit(req.user._id);
  if (!reserved) return sendAiLimitExhausted(res);

  try {
    const prompt = `Generate a science fiction character portrait for a Star Citizen-style space opera game. The character is a crew member or independent operator. Style: cinematic, dramatic lighting, detailed, realistic. Character description: ${description}. Return a single portrait image, head and shoulders, dark space background.`;

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash-image',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: { responseModalities: [Modality.TEXT, Modality.IMAGE] },
    });

    const parts = response.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find(p => p.inlineData);
    if (!imagePart) throw new Error('No image returned from Gemini');

    const { data: base64Data, mimeType } = imagePart.inlineData;
    const portrait_url = await uploadPortraitFromBase64(req.user.discord_id, base64Data, mimeType);

    // Persist immediately. Previously only the onboarding submit wrote to
    // user.avatar, so post-onboarding regenerations were lost. Saving here
    // means the ID card widget/modal shows the new portrait as soon as the
    // caller refetches `me`, and the value survives future Discord logins
    // (the auth callback preserves URL-form avatars).
    await User.findByIdAndUpdate(req.user._id, { avatar: portrait_url });

    res.json({ portrait_url });
  } catch (err) {
    await refundAiCredit(req.user._id);
    console.error('[Portrait] Gemini error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Lightweight read of the player's AI usage counter, so the UI can show
// "N of 3 drafts remaining" without having to pull the full user doc.
router.get('/ai-usage', isAuthenticated, async (req, res) => {
  const u = await User.findById(req.user._id).select('ai_generations_used');
  res.json({ used: u?.ai_generations_used || 0, limit: AI_LIFETIME_LIMIT });
});

module.exports = router;
