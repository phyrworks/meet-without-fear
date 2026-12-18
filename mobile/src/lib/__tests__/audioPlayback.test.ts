/**
 * The expo-av → expo-audio port (Expo SDK 55 removed expo-av): what the speech hooks rely on from a played sound.
 */
import { Platform } from 'react-native';

type StatusListener = (status: { didJustFinish: boolean }) => void;

const players: Array<{
  source: unknown;
  play: jest.Mock;
  pause: jest.Mock;
  remove: jest.Mock;
  subscription: { remove: jest.Mock };
  finish: () => void;
}> = [];

jest.mock('expo-audio', () => ({
  setAudioModeAsync: jest.fn().mockResolvedValue(undefined),
  createAudioPlayer: jest.fn((source: unknown) => {
    let listener: StatusListener | null = null;
    const subscription = { remove: jest.fn() };
    const player = {
      source,
      play: jest.fn(),
      pause: jest.fn(),
      remove: jest.fn(),
      subscription,
      finish: () => listener?.({ didJustFinish: true }),
      addListener: jest.fn((event: string, cb: StatusListener) => {
        if (event === 'playbackStatusUpdate') listener = cb;
        return subscription;
      }),
    };
    players.push(player);
    return player;
  }),
}));

import { setAudioModeAsync } from 'expo-audio';
import { playSound, setPlaybackAudioMode, setRecordingAudioMode } from '../audioPlayback';

beforeEach(() => {
  players.length = 0;
  jest.clearAllMocks();
});

describe('playSound', () => {
  it('starts playing the source at once', () => {
    playSound({ uri: 'file:///tts.mp3' });
    expect(players).toHaveLength(1);
    expect(players[0].source).toEqual({ uri: 'file:///tts.mp3' });
    expect(players[0].play).toHaveBeenCalledTimes(1);
  });

  it('releases the player and reports the end once, when playback finishes', () => {
    const onFinish = jest.fn();
    playSound({ uri: 'file:///tts.mp3' }, onFinish);
    players[0].finish();
    players[0].finish();
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(players[0].remove).toHaveBeenCalledTimes(1);
    expect(players[0].subscription.remove).toHaveBeenCalledTimes(1);
  });

  it('stop pauses and releases without reporting an end; a second stop does nothing', () => {
    const onFinish = jest.fn();
    const sound = playSound({ uri: 'file:///tts.mp3' }, onFinish);
    sound.stop();
    sound.stop();
    players[0].finish();
    expect(players[0].pause).toHaveBeenCalledTimes(1);
    expect(players[0].remove).toHaveBeenCalledTimes(1);
    expect(onFinish).not.toHaveBeenCalled();
  });
});

describe('audio modes (the expo-av settings they replace)', () => {
  it('playback: plays in silent mode, no recording, not in the background', async () => {
    await setPlaybackAudioMode();
    expect(setAudioModeAsync).toHaveBeenCalledWith(
      expect.objectContaining({ playsInSilentMode: true, allowsRecording: false, shouldPlayInBackground: false })
    );
  });

  it('recording: plays in silent mode and allows recording', async () => {
    await setRecordingAudioMode();
    expect(setAudioModeAsync).toHaveBeenCalledWith(
      expect.objectContaining({ playsInSilentMode: true, allowsRecording: true })
    );
  });

  it('ducks other audio on Android (shouldDuckAndroid) and mixes on iOS (expo-av default)', async () => {
    await setPlaybackAudioMode();
    const expected = Platform.OS === 'android' ? 'duckOthers' : 'mixWithOthers';
    expect(setAudioModeAsync).toHaveBeenCalledWith(expect.objectContaining({ interruptionMode: expected }));
  });
});
