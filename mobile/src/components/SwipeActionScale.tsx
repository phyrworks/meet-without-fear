/**
 * Scales a swipe action (the delete icon and label behind a swiped row) with the drag: half size at rest, full size
 * once the row has moved `fullAt` points to the left.
 *
 * gesture-handler 3 removed the legacy `Swipeable`, whose `renderRightActions` received an `Animated` drag value; its
 * replacement, `ReanimatedSwipeable`, passes a Reanimated shared value, which needs an animated style inside a
 * component (SDK 58 upgrade, work-4aso.1).
 */
import type { ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  type SharedValue,
} from 'react-native-reanimated';

interface SwipeActionScaleProps {
  /** The row's horizontal translation, as `renderRightActions` receives it (negative while swiping left). */
  translation: SharedValue<number>;
  /** Drag distance, in points, at which the action reaches full size. */
  fullAt?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

export function SwipeActionScale({ translation, fullAt = 100, style, children }: SwipeActionScaleProps) {
  const scaled = useAnimatedStyle(() => ({
    transform: [{ scale: interpolate(translation.value, [-fullAt, 0], [1, 0.5], Extrapolation.CLAMP) }],
  }));
  return <Animated.View style={[style, scaled]}>{children}</Animated.View>;
}
