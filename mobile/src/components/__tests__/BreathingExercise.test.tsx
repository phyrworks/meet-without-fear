import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react-native';
import { BreathingExercise } from '../BreathingExercise';

// Note: react-native-reanimated is mocked globally in jest.setup.js

describe('BreathingExercise', () => {
  const defaultProps = {
    visible: true,
    intensityBefore: 7,
    onComplete: jest.fn(),
    onClose: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('renders modal when visible', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    expect(screen.getByTestId('breathing-modal')).toBeTruthy();
  });

  it('shows title', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    expect(screen.getByText('4-7-8 Breathing')).toBeTruthy();
  });

  it('shows ready state initially', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    expect(screen.getByText('Take a deep breath in and out, then begin')).toBeTruthy();
    expect(screen.getByTestId('ready-dot')).toBeTruthy();
  });

  it('shows start button in ready state', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    expect(screen.getByTestId('start-button')).toBeTruthy();
    expect(screen.getByText('Begin')).toBeTruthy();
  });

  it('hides countdown timer initially', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    expect(screen.queryByTestId('countdown-timer')).toBeNull();
  });

  it('shows skip button', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    expect(screen.getByTestId('skip-button')).toBeTruthy();
    expect(screen.getByText('Skip for now')).toBeTruthy();
  });

  it('calls onClose when skip is pressed', async () => {
    const onClose = jest.fn();
    await render(<BreathingExercise {...defaultProps} onClose={onClose} />);
    await fireEvent.press(screen.getByTestId('skip-button'));
    expect(onClose).toHaveBeenCalled();
  });

  it('starts directly with inhale when start is pressed', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    await fireEvent.press(screen.getByTestId('start-button'));
    expect(screen.getByText('Breathe')).toBeTruthy();
    expect(screen.getByText('In through the nose')).toBeTruthy();
    expect(screen.getByText('Breathe in through your nose')).toBeTruthy();
  });

  it('transitions to hold phase after inhale', async () => {
    await render(<BreathingExercise {...defaultProps} phaseDuration={100} />);
    await fireEvent.press(screen.getByTestId('start-button'));
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(screen.getByText('Hold')).toBeTruthy();
    expect(screen.getByText('Hold your breath gently')).toBeTruthy();
  });

  it('shows out the mouth during exhale', async () => {
    await render(<BreathingExercise {...defaultProps} phaseDuration={100} />);
    await fireEvent.press(screen.getByTestId('start-button'));
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(screen.getByText('Breathe')).toBeTruthy();
    expect(screen.getByText('Out the mouth')).toBeTruthy();
    expect(screen.getByText('Exhale slowly through your mouth')).toBeTruthy();
  });

  it('shows back to chat button', async () => {
    await render(<BreathingExercise {...defaultProps} />);
    expect(screen.getByTestId('back-button')).toBeTruthy();
    expect(screen.getByText('← Back to chat')).toBeTruthy();
  });

  it('calls onClose when back button is pressed', async () => {
    const onClose = jest.fn();
    await render(<BreathingExercise {...defaultProps} onClose={onClose} />);
    await fireEvent.press(screen.getByTestId('back-button'));
    expect(onClose).toHaveBeenCalled();
  });

  describe('when not visible', () => {
    it('does not render content when not visible', async () => {
      await render(<BreathingExercise {...defaultProps} visible={false} />);
      expect(screen.queryByText('4-7-8 Breathing')).toBeNull();
    });
  });

  describe('intensity check after exercise', () => {
    it('shows intensity check UI after completing cycles', async () => {
      await render(<BreathingExercise {...defaultProps} cycles={1} phaseDuration={100} />);

      // Start exercise
      await fireEvent.press(screen.getByTestId('start-button'));

      // Wait for all phases to complete (inhale + hold + exhale = 300ms)
      await act(async () => {
        jest.advanceTimersByTime(350);
      });

      await waitFor(
        () => {
          expect(screen.getByText('How are you feeling now?')).toBeTruthy();
        },
        { timeout: 1000 }
      );
    });

    it('shows intensity slider initialized to before value', async () => {
      await render(<BreathingExercise {...defaultProps} cycles={1} phaseDuration={100} />);

      await fireEvent.press(screen.getByTestId('start-button'));

      await act(async () => {
        jest.advanceTimersByTime(350);
      });

      await waitFor(
        () => {
          // Should show slider with initial value matching intensityBefore
          expect(screen.getByTestId('intensity-slider')).toBeTruthy();
          // Check that value shows the initialized intensity and current label.
          expect(screen.getByText('7 - Moderate')).toBeTruthy();
        },
        { timeout: 1000 }
      );
    });

    it('calls onComplete with intensity when done is pressed', async () => {
      const onComplete = jest.fn();
      await render(
                <BreathingExercise {...defaultProps} onComplete={onComplete} cycles={1} phaseDuration={100} />
              );

      await fireEvent.press(screen.getByTestId('start-button'));

      await act(async () => {
        jest.advanceTimersByTime(350);
      });

      await waitFor(
        () => {
          expect(screen.getByTestId('done-button')).toBeTruthy();
        },
        { timeout: 1000 }
      );

      // Complete with default value (7, matching intensityBefore)
      await fireEvent.press(screen.getByTestId('done-button'));
      expect(onComplete).toHaveBeenCalledWith(7);
    });
  });
});
