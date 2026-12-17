import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { NeedCard } from '../NeedCard';

describe('NeedCard', () => {
  const defaultNeed = {
    category: 'Security',
    description: 'A need for safety and stability',
  };

  it('renders the need category', async () => {
    await render(<NeedCard need={defaultNeed} />);
    expect(screen.getByText('Security')).toBeTruthy();
  });

  it('renders the need description', async () => {
    await render(<NeedCard need={defaultNeed} />);
    expect(screen.getByText('A need for safety and stability')).toBeTruthy();
  });

  it('calls onPress when pressed', async () => {
    const onPress = jest.fn();
    await render(<NeedCard need={defaultNeed} onPress={onPress} />);
    await fireEvent.press(screen.getByText('Security'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('is not pressable when onPress is not provided', async () => {
    await render(<NeedCard need={defaultNeed} testID="need-card" />);
    const card = screen.getByTestId('need-card');
    expect(card).toBeTruthy();
  });

  it('uses the current appearance palette for readable text', async () => {
    await render(<NeedCard need={defaultNeed} testID="need-card" />);

    expect(StyleSheet.flatten(screen.getByText('Security').props.style).color).toBe('#6c6961');
    expect(StyleSheet.flatten(screen.getByText('A need for safety and stability').props.style).color).toBe('#1a1815');
  });
});
