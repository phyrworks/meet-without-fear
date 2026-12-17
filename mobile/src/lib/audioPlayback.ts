/**
 * Sound playback and audio-session modes on expo-audio.
 *
 * Expo SDK 55 removed expo-av, which the speech hooks used for `Audio.Sound` and `Audio.setAudioModeAsync`
 * (SDK 58 upgrade, work-4aso.1). This keeps their behavior: a sound starts at once, is released when it ends or is
 * stopped, and the audio modes match the expo-av settings they replace.
 */
import { Platform } from 'react-native';
import { createAudioPlayer, setAudioModeAsync, type AudioSource } from 'expo-audio';

/**
 * expo-av's behavior here: mix with other apps' audio on iOS (its default `interruptionModeIOS`), duck it on Android
 * (`shouldDuckAndroid: true`).
 */
const interruptionMode = Platform.OS === 'android' ? 'duckOthers' : 'mixWithOthers';

/** Playback: plays even in silent mode, no recording, stops in the background. */
export function setPlaybackAudioMode(): Promise<void> {
  return setAudioModeAsync({
    playsInSilentMode: true,
    allowsRecording: false,
    shouldPlayInBackground: false,
    interruptionMode,
  });
}

/** Recording (voice input): the session allows the microphone and still plays in silent mode. */
export function setRecordingAudioMode(): Promise<void> {
  return setAudioModeAsync({
    playsInSilentMode: true,
    allowsRecording: true,
    interruptionMode,
  });
}

export interface PlayingSound {
  /** Stops playback and releases the player. Does not call `onFinish`. Safe to call more than once. */
  stop(): void;
}

/** Plays `source` at once; releases the player and calls `onFinish` when it plays to the end. */
export function playSound(source: AudioSource, onFinish?: () => void): PlayingSound {
  const player = createAudioPlayer(source);
  let released = false;
  const release = () => {
    if (released) return false;
    released = true;
    subscription.remove();
    player.remove();
    return true;
  };
  const subscription = player.addListener('playbackStatusUpdate', (status) => {
    if (status.didJustFinish && release()) {
      onFinish?.();
    }
  });
  player.play();
  return {
    stop() {
      if (released) return;
      player.pause();
      release();
    },
  };
}
