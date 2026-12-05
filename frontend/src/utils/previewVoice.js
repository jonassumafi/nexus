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
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: micDeviceId ? { exact: micDeviceId } : undefined,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });

  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ sampleRate: 48000 });
  try { if (ctx.state === 'suspended') await ctx.resume(); } catch {}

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

  // Route to the chosen output device. ctx.destination always plays to
  // the OS default; if the user picked a specific speaker, we have to
  // go via a MediaStreamDestination and an <audio> element with setSinkId.
  let audioEl = null;
  let dest = null;
  if (outputDeviceId && typeof HTMLAudioElement !== 'undefined') {
    try {
      dest = ctx.createMediaStreamDestination();
      output.connect(dest);
      audioEl = new Audio();
      audioEl.autoplay = true;
      audioEl.srcObject = dest.stream;
      if (typeof audioEl.setSinkId === 'function') {
        await audioEl.setSinkId(outputDeviceId).catch(() => {});
      }
      try { await audioEl.play(); } catch {}
    } catch (err) {
      console.warn('[preview] custom sink failed, falling back to default:', err?.message);
      output.connect(ctx.destination);
    }
  } else {
    output.connect(ctx.destination);
  }

  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    try { if (audioEl) { audioEl.pause(); audioEl.srcObject = null; } } catch {}
    try { stream.getTracks().forEach(t => t.stop()); } catch {}
    try { srsChain?.dispose?.(); } catch {}
    try { if (preEmphasis) preEmphasis.disconnect(); } catch {}
    try { mixer.disconnect(); } catch {}
    try { source.disconnect(); } catch {}
    try { if (dest) dest.disconnect(); } catch {}
    try { await ctx.close(); } catch {}
  };

  return { stop };
}
