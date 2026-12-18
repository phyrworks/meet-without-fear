/**
 * ShareTopicPanel Component Tests
 *
 * Tests for the Phase 1 share topic suggestion panel.
 * This panel appears when the reconciler suggests sharing additional context.
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react-native';
import { ShareTopicPanel } from '../ShareTopicPanel';

describe('ShareTopicPanel', () => {
  const defaultProps = {
    visible: true,
    onPress: jest.fn(),
    action: 'OFFER_SHARING' as const,
    partnerName: 'Partner',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('visibility', () => {
    it('renders when visible is true', async () => {
      await render(<ShareTopicPanel {...defaultProps} />);
      expect(screen.getByTestId('share-topic-panel')).toBeTruthy();
    });

    it('does not render when visible is false', async () => {
      await render(<ShareTopicPanel {...defaultProps} visible={false} />);
      expect(screen.queryByTestId('share-topic-panel')).toBeNull();
    });
  });

  describe('content', () => {
    it('displays the suggestion text with partner name', async () => {
      await render(<ShareTopicPanel {...defaultProps} />);
      expect(screen.getByText('Opportunity to share with Partner')).toBeTruthy();
    });

    it('displays correct name when partnerName changes', async () => {
      await render(<ShareTopicPanel {...defaultProps} partnerName="Alex" />);
      expect(screen.getByText('Opportunity to share with Alex')).toBeTruthy();
    });
  });

  describe('interaction', () => {
    it('calls onPress when tapped', async () => {
      const onPress = jest.fn();
      await render(<ShareTopicPanel {...defaultProps} onPress={onPress} />);
      await fireEvent.press(screen.getByTestId('share-topic-panel'));
      expect(onPress).toHaveBeenCalledTimes(1);
    });
  });

  describe('action differentiation', () => {
    it('renders with OFFER_SHARING action', async () => {
      await render(<ShareTopicPanel {...defaultProps} action="OFFER_SHARING" />);
      expect(screen.getByTestId('share-topic-panel')).toBeTruthy();
    });

    it('renders with OFFER_OPTIONAL action', async () => {
      await render(<ShareTopicPanel {...defaultProps} action="OFFER_OPTIONAL" />);
      expect(screen.getByTestId('share-topic-panel')).toBeTruthy();
    });
  });
});
