/**
 * SessionChatHeader Component Tests
 *
 * Tests the minimal chat-centric header for session screens.
 * Shows partner info and online status - clean chat experience.
 */

import React from 'react';
import { render, fireEvent } from '@testing-library/react-native';
import { SessionChatHeader } from '../SessionChatHeader';
import { ConnectionStatus } from '@meet-without-fear/shared';

describe('SessionChatHeader', () => {
  describe('rendering', () => {
    it('renders with default name (Meet Without Fear) when no partner name provided', async () => {
      const { getByTestId } = await render(<SessionChatHeader />);

      expect(getByTestId('session-chat-header-partner-name')).toHaveTextContent(
        'Meet Without Fear'
      );
    });

    it('renders partner name when provided', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader partnerName="Alex" />
            );

      expect(getByTestId('session-chat-header-partner-name')).toHaveTextContent(
        'Alex'
      );
    });

    it('shows online status when no partner (AI mode)', async () => {
      const { getByTestId } = await render(<SessionChatHeader />);

      expect(getByTestId('session-chat-header-online-status')).toHaveTextContent(
        'online'
      );
    });
  });

  describe('partner status', () => {
    it('shows offline status by default when partner is provided', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader partnerName="Alex" />
            );

      expect(getByTestId('session-chat-header-online-status')).toHaveTextContent(
        'offline'
      );
    });

    it('shows online status when partner is online', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader partnerName="Alex" partnerOnline={true} />
            );

      expect(getByTestId('session-chat-header-online-status')).toHaveTextContent(
        'online'
      );
    });

    it('shows offline when connected but partner not online', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader
                partnerName="Alex"
                partnerOnline={false}
                connectionStatus={ConnectionStatus.CONNECTED}
              />
            );

      expect(getByTestId('session-chat-header-online-status')).toHaveTextContent(
        'offline'
      );
    });

    it('shows offline when partner online but connection not connected', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader
                partnerName="Alex"
                partnerOnline={true}
                connectionStatus={ConnectionStatus.CONNECTING}
              />
            );

      // Partner is online but connection not fully established, so effectively offline
      expect(getByTestId('session-chat-header-online-status')).toHaveTextContent(
        'offline'
      );
    });
  });

  describe('brief status', () => {
    it('shows brief status when provided', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader partnerName="Alex" briefStatus="invited" />
            );

      expect(getByTestId('session-chat-header-brief-status')).toHaveTextContent(
        'invited'
      );
    });

    it('does not show brief status when not provided', async () => {
      const { queryByTestId } = await render(
              <SessionChatHeader partnerName="Alex" />
            );

      expect(queryByTestId('session-chat-header-brief-status')).toBeNull();
    });

    it('renders right action instead of brief status when provided', async () => {
      const onPress = jest.fn();
      const { getByTestId, queryByTestId } = await render(
              <SessionChatHeader
                partnerName="Alex"
                briefStatus="invited"
                rightAction={{
                  icon: 'share',
                  accessibilityLabel: 'Share invitation',
                  onPress,
                }}
              />
            );

      await fireEvent.press(getByTestId('session-chat-header-right-action'));

      expect(onPress).toHaveBeenCalledTimes(1);
      expect(queryByTestId('session-chat-header-brief-status')).toBeNull();
    });
  });

  describe('conversation topic', () => {
    it('shows the conversation topic below the partner name when provided', async () => {
      const { getByTestId, queryByTestId } = await render(
              <SessionChatHeader
                partnerName="Alex"
                conversationTopic="Feeling stuck about household responsibilities"
              />
            );

      expect(getByTestId('session-chat-header-conversation-topic')).toHaveTextContent(
        'Feeling stuck about household responsibilities'
      );
      expect(queryByTestId('session-chat-header-online-status')).toBeNull();
    });

    it('falls back to online status when the conversation topic is blank', async () => {
      const { getByTestId, queryByTestId } = await render(
              <SessionChatHeader partnerName="Alex" conversationTopic="   " />
            );

      expect(queryByTestId('session-chat-header-conversation-topic')).toBeNull();
      expect(getByTestId('session-chat-header-online-status')).toHaveTextContent(
        'offline'
      );
    });
  });

  describe('interactions', () => {
    it('calls onPress when header center is pressed', async () => {
      const onPress = jest.fn();
      const { getByTestId } = await render(
              <SessionChatHeader onPress={onPress} />
            );

      await fireEvent.press(getByTestId('session-chat-header-center-touchable'));

      expect(onPress).toHaveBeenCalledTimes(1);
    });

    it('does not render touchable wrapper when onPress is not provided', async () => {
      const { queryByTestId } = await render(<SessionChatHeader />);

      expect(queryByTestId('session-chat-header-center-touchable')).toBeNull();
    });
  });

  describe('custom testID', () => {
    it('uses custom testID when provided', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader testID="custom-header" />
            );

      expect(getByTestId('custom-header')).toBeTruthy();
      expect(getByTestId('custom-header-partner-name')).toBeTruthy();
      expect(getByTestId('custom-header-online-status')).toBeTruthy();
    });
  });

  describe('layout', () => {
    it('renders status row below the partner name', async () => {
      const { getByTestId } = await render(
              <SessionChatHeader partnerName="Alex" partnerOnline={true} />
            );

      // Verify both elements exist
      expect(getByTestId('session-chat-header-partner-name')).toBeTruthy();
      expect(getByTestId('session-chat-header-online-status')).toBeTruthy();
      expect(getByTestId('status-dot')).toBeTruthy();
    });
  });
});
