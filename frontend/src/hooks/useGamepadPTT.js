// Gamepad-driven PTT support — a thin RAF poller that watches
// connected HOTAS / throttle / controller buttons and fires
// onPress / onRelease callbacks when the configured Pad<index>:Btn<n>
// binding changes state. No-op when pttKey isn't a Pad* string, so
// the existing keyboard + mouse uiohook-napi path is completely
// unaffected.
//
// Binding format: "Pad<gamepadIndex>:Btn<buttonIndex>"
//   e.g. "Pad0:Btn3" — fourth button on the first connected gamepad.
//
// Also exported: parsePadKey() (returns {pad, btn} or null) and
// captureGamepadKey(timeoutMs) (resolves to a Pad*:Btn* string the
// first time any pad button is pressed — used by the PTT-rebind UI).

import { useEffect, useRef } from 'react';

export function isPadKey(key) {
  return typeof key === 'string' && /^Pad\d+:Btn\d+$/.test(key);
}

export function parsePadKey(key) {
  if (!isPadKey(key)) return null;
  const m = key.match(/^Pad(\d+):Btn(\d+)$/);
  return { pad: Number(m[1]), btn: Number(m[2]) };
}

export function formatPadKey(padIndex, btnIndex) {
  return `Pad${padIndex}:Btn${btnIndex}`;
}

// Hook — mounts a RAF loop when pttKey is a Pad* binding, and fires
// onPress / onRelease on edges. Refs keep the loop from re-mounting
// on every render.
export default function useGamepadPTT({ pttKey, onPress, onRelease }) {
  const pressRef = useRef(onPress);
  const releaseRef = useRef(onRelease);
  const pttKeyRef = useRef(pttKey);
  useEffect(() => { pressRef.current = onPress; }, [onPress]);
  useEffect(() => { releaseRef.current = onRelease; }, [onRelease]);
  useEffect(() => { pttKeyRef.current = pttKey; }, [pttKey]);

  useEffect(() => {
    if (!isPadKey(pttKey)) return;         // no-op for keyboard/mouse bindings
    if (typeof navigator === 'undefined' || !navigator.getGamepads) return;

    let raf = 0;
    let pressed = false;

    const tick = () => {
      // Re-parse every tick so a live rebind to a different pad/btn
      // takes effect immediately without tearing down the loop.
      const target = parsePadKey(pttKeyRef.current);
      if (!target) { raf = requestAnimationFrame(tick); return; }
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = pads && pads[target.pad];
      const btn = pad && pad.buttons && pad.buttons[target.btn];
      const nowDown = !!(btn && btn.pressed);
      if (nowDown && !pressed) {
        pressed = true;
        try { pressRef.current?.(); } catch {}
      } else if (!nowDown && pressed) {
        pressed = false;
        try { releaseRef.current?.(); } catch {}
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      // On unmount of an active press, synthesise a release so the
      // radio doesn't sit "transmitting" forever.
      if (pressed) { try { releaseRef.current?.(); } catch {} }
    };
  }, [pttKey]);
}

// One-shot capture helper for the rebind UI: resolves with the first
// button press seen across all connected gamepads, or null on timeout.
// Does NOT interfere with the active PTT poller (that one only reacts
// to its configured binding).
export function captureGamepadKey(timeoutMs = 10000) {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.getGamepads) {
      resolve(null);
      return;
    }
    let raf = 0;
    let done = false;
    // Snapshot the initial button-down state so we only react to a
    // press EDGE, not to a button already being held.
    const initialDown = new Map();
    const snap = () => {
      const pads = navigator.getGamepads() || [];
      for (let p = 0; p < pads.length; p++) {
        const g = pads[p];
        if (!g || !g.buttons) continue;
        for (let b = 0; b < g.buttons.length; b++) {
          initialDown.set(`${p}:${b}`, !!g.buttons[b].pressed);
        }
      }
    };
    snap();

    const finish = (val) => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);

    const tick = () => {
      const pads = navigator.getGamepads() || [];
      for (let p = 0; p < pads.length; p++) {
        const g = pads[p];
        if (!g || !g.buttons) continue;
        for (let b = 0; b < g.buttons.length; b++) {
          const pressed = !!g.buttons[b].pressed;
          const wasDown = initialDown.get(`${p}:${b}`) === true;
          if (pressed && !wasDown) {
            clearTimeout(timer);
            finish(formatPadKey(p, b));
            return;
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  });
}
