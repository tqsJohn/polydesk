import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { isMotionReduced, watchReducedMotion } from "../web";

const isWeb = Platform.OS === "web";
const watch = isWeb ? watchReducedMotion : () => () => undefined;
const read = isWeb ? isMotionReduced : () => false;

/** 系统设置了减少动态效果。手机上一直为 false：转圈是系统自己的控件，由系统决定。 */
export const useReducedMotion = (): boolean => useSyncExternalStore(watch, read);
