// 颜色与字体只在这里定义。浅色主题用公司 CIS 配色；深色主题的文字与边框用宿主的颜色，否则对比度不够。
import type { PluginTheme } from "@getpaseo/plugin";

export const CIS = {
  text: "#333333",
  textMuted: "rgba(51, 51, 51, 0.74)", // 由正文色淡化：标准灰（128）在白底上对比度只有 3.95，这个约 5.6
  gray: "#808080",
  primary: "#00558C",
  auxBlue: "#7CA2C9",
  red: "#E5352C",
  orange: "#F19156",
  green: "#7DB956",
} as const;

const WHITE = "#FFFFFF";
const WEB_FONTS = 'Calibri, "Microsoft JhengHei", sans-serif';

/** mark 用于图标与圆点，不能用于文字。橙与绿在浅色下不到 3:1，旁边必须有文字写明同一件事。fill 与 line 是提示框的底色与边框。 */
export interface ToneColors { mark: string; fill: string; line: string }

export interface UiTheme {
  dark: boolean;
  /** 窄屏：对话框是底部的面板，选项排成一列，主要按钮占满宽度。 */
  compact: boolean;
  /** 控件的高度：触屏至少 44。对话框也从这里取，手机上 Modal 的内容取不到 context。 */
  controlHeight: number;
  /** 各处字号统一加上它：Calibri 的字面比系统字体小，看起来小一号。 */
  fontOffset: number;
  /** 控件中的中文下移的距离：行高按 Calibri 计算，正黑体的字会偏高。 */
  cjkShift: number;
  text: string;
  textMuted: string;
  primary: string;
  onPrimary: string;
  link: string;
  /** 卡片、分隔线与按钮的细边框。 */
  border: string;
  /** 输入框与勾选框的边框，要能看出范围：两种主题下对比度都不低于 3:1。 */
  outline: string;
  surface: string;
  /** 分栏与内嵌区的底色，叠加在 surface 或 card 上。 */
  raised: string;
  /** 卡片、按钮与菜单的底色。 */
  card: string;
  /** 标签的底色。 */
  chip: string;
  linkChip: string;
  cardShadow: string;
  menuShadow: string;
  danger: string;
  warning: string;
  success: string;
  tones: Record<"info" | "danger" | "warning" | "success", ToneColors>;
  fontFamily: string | undefined;
}

/** 淡化一种颜色，alpha 为 0～1。color 只能是 #rrggbb。 */
const fade = (color: string, alpha: number): string => `rgba(${parseColor(color)?.join(", ")}, ${alpha})`;

/** 支持 #rgb、#rrggbb、rgb()、rgba()；其他写法返回 null。 */
function parseColor(color: string): number[] | null {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (hex) {
    const digits = hex.length === 3 ? [...hex].map((digit) => digit + digit) : (hex.match(/../g) ?? []);
    return digits.map((pair) => Number.parseInt(pair, 16));
  }
  const channels = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/i.exec(color.trim());
  return channels ? channels.slice(1, 4).map(Number) : null;
}

/** WCAG 相对亮度，0 为黑，1 为白。 */
function luminance(channels: readonly number[]): number {
  const [red, green, blue] = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function isDark(surface: string): boolean {
  const channels = parseColor(surface);
  return channels !== null && luminance(channels) < 0.5;
}

const BUTTON_TONE = { primary: "onPrimary", secondary: "text", next: "link", danger: "danger" } as const;

export type ButtonKind = keyof typeof BUTTON_TONE;
interface ButtonState { kind: ButtonKind; quiet: boolean; busy: boolean }
interface ButtonColors { tone: "text" | "textMuted" | "link" | "danger" | "onPrimary"; fill: string }

/** 执行中的底色。 */
const busyFill = (ui: UiTheme, kind: ButtonKind): string => (kind === "danger" ? ui.tones.danger.fill : kind === "secondary" ? ui.chip : ui.linkChip);

/**
 * 按钮中文字、图标与转圈的颜色，以及底色。执行中的不能像不可用的那样整个淡化，否则文字与转圈看不清：
 * 只有底色换成淡色，文字一律用正文的颜色，其他颜色在部分宿主主题的卡片上不到 4.5。
 */
export function buttonColors(ui: UiTheme, { kind, quiet, busy }: ButtonState): ButtonColors {
  if (busy) return { tone: "text", fill: busyFill(ui, kind) };
  const tone = quiet && kind === "secondary" ? "textMuted" : BUTTON_TONE[kind];
  return { tone, fill: quiet ? "transparent" : kind === "primary" ? ui.primary : ui.card };
}

const toneColors = (mark: string, dark: boolean): ToneColors => ({ mark, fill: fade(mark, 0.07), line: fade(mark, dark ? 0.35 : 0.3) });

export interface UiLayout { platform: "ios" | "android" | "web"; compact: boolean }

export function resolveUiTheme({ colors }: PluginTheme, { platform, compact }: UiLayout): UiTheme {
  const dark = isDark(colors.surface0);
  const web = platform === "web";
  const link = dark ? CIS.auxBlue : CIS.primary;
  return {
    dark,
    compact,
    controlHeight: compact || !web ? 44 : 32,
    fontOffset: web ? 1 : 0,
    cjkShift: web ? 1.5 : 0,
    text: dark ? colors.foreground : CIS.text,
    textMuted: dark ? colors.foregroundMuted : CIS.textMuted,
    primary: CIS.primary,
    onPrimary: WHITE,
    link,
    border: dark ? fade(WHITE, 0.09) : fade(CIS.text, 0.12),
    outline: CIS.gray,
    surface: colors.surface0,
    raised: dark ? fade(WHITE, 0.03) : fade(CIS.primary, 0.05),
    card: dark ? colors.surface2 : colors.surface0,
    chip: fade(dark ? WHITE : CIS.text, 0.06),
    linkChip: dark ? fade(CIS.primary, 0.22) : fade(CIS.primary, 0.08),
    cardShadow: `0 1px 2px ${dark ? "rgba(0, 0, 0, 0.25)" : fade(CIS.text, 0.07)}`,
    menuShadow: `0 6px 24px ${dark ? "rgba(0, 0, 0, 0.5)" : fade(CIS.text, 0.16)}`,
    danger: colors.statusDanger,
    warning: colors.statusWarning,
    success: colors.statusSuccess,
    tones: {
      info: { ...toneColors(CIS.auxBlue, dark), mark: link },
      danger: toneColors(CIS.red, dark),
      warning: toneColors(CIS.orange, dark),
      success: toneColors(CIS.green, dark),
    },
    fontFamily: web ? WEB_FONTS : undefined, // 手机上没有这两种字体，用系统字体
  };
}
