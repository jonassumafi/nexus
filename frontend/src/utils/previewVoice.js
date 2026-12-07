// Preview Voice — local-only playback of the operator's own mic through
// a radio's TX DSP chain, so they can hear what listeners will hear
// before they key up. Independent from the live mic chain used for
// transmission: creates its own AudioContext, its own getUserMedia
// stream, and routes the processed audio straight to the speakers.
// Nothing hits the UDP TX path; nothing is heard by peers.
//
// Usage:
//   const preview = await createVoicePreview({ srsSpec, srsBand, micDeviceId, outputDeviceId });
//   // mic is live through the radio filter to speakers
//   // ...
//   await preview.stop();      // tears down the context + stops tracks

import { buildSrsChain, ensureCvsdWorkletLoaded } from './srsChain';

export async function createVoicePreview({
  srsSpec = null,
  srsBand = 'VHF',
  micDeviceId = null,
  outputDeviceId = null,
} = {}) {
  // Disable AEC / NS / AGC on the mic for preview — those stages all
  // add tens of milliseconds of buffering, and the "echo cancellation"
  // reference signal is irrelevant when the output goes straight to
  // headphones. Keeps the preview tight.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: micDeviceId ? { exact: micDeviceId } : undefined,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
    video: false,
  });

  const Ctx = window.AudioContext || window.webkitAudioContext;
  // latencyHint: 'interactive' asks Chromium for the smallest audio
  // buffer the OS driver will give us. The default 'playback' hint
  // tolerates buffering for stability; 'interactive' prioritises
  // response time — exactly what a preview wants.
  const ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
  try { if (ctx.state === 'suspended') await ctx.resume(); } catch {}
  // Route directly to the chosen output device via AudioContext.setSinkId
  // (Chrome 110+ / Electron 33). The previous implementation piped the
  // graph through a MediaStreamDestination + HTMLAudioElement with
  // setSinkId, which drags the audio through Chromium's WebRTC pipeline
  // — that pipeline has its own jitter buffer and on some systems
  // accumulates seconds of latency, causing the "I spoke 20 s ago and
  // it's just coming out now" symptom. ctx-level setSinkId bypasses
  // all of that. Silently ignored if the API isn't available.
  if (outputDeviceId && typeof ctx.setSinkId === 'function') {
    try { await ctx.setSinkId(outputDeviceId); } catch {}
  }

  const source = ctx.createMediaStreamSource(stream);
  const mixer = ctx.createGain();
  mixer.gain.value = 1.0;
  source.connect(mixer);

  let output = mixer;
  let srsChain = null;
  if (srsSpec?.txEffect) {
    try {
      await ensureCvsdWorkletLoaded(ctx);
      srsChain = buildSrsChain(ctx, srsSpec.txEffect);
      if (srsChain) {
        mixer.connect(srsChain.input);
        output = srsChain.output;
      }
    } catch (err) {
      console.warn('[preview] SRS chain build failed, routing dry:', err?.message);
    }
  }

  // Matches the live TX pre-emphasis on FM bands so the preview mirrors
  // what listeners hear.
  let preEmphasis = null;
  if (srsBand === 'FM') {
    preEmphasis = ctx.createBiquadFilter();
    preEmphasis.type = 'highshelf';
    preEmphasis.frequency.value = 2122;
    preEmphasis.gain.value = 6;
    output.connect(preEmphasis);
    output = preEmphasis;
  }

  // Master attenuation — the mic + autoGainControl + SRS stages combine
  // into a hot signal, and ctx.destination gives them unity gain to the
  // speakers with no headroom. Start at ~0.18 so first-touch isn't
  // ear-splitting; users can nudge up system volume if they want more.
  const masterGain = ctx.createGain();
  masterGain.gain.value = 0.18;
  output.connect(masterGain);
  output = masterGain;

  // One final destination — ctx.destination. The sink was already set
  // at the context level above (if a custom output device was picked),
  // so this one hop goes straight to the OS driver with no WebRTC
  // pipeline in between.
  output.connect(ctx.destination);

  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    try { stream.getTracks().forEach(t => t.stop()); } catch {}
    try { srsChain?.dispose?.(); } catch {}
    try { if (preEmphasis) preEmphasis.disconnect(); } catch {}
    try { mixer.disconnect(); } catch {}
    try { source.disconnect(); } catch {}
    try { await ctx.close(); } catch {}
  };

  return { stop };
}
