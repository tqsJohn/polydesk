// 带主题与 testID 的基础控件。主题由 props 传入：Modal 的内容取不到插件自己的 context。
import { Children, createContext, type ReactNode, type Ref, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Platform, Pressable, Text, TextInput as WebTextInput, View, type ViewStyle } from "react-native";
import { AnnouncerContext, HIDDEN, LiveRegion, useAnnouncement } from "../hooks/announce";
import { HostIdContext } from "../hooks/host";
import { SubmissionContext } from "../hooks/submissions";
import { useFocusKeeper } from "../hooks/useFocusKeeper";
import { useReducedMotion } from "../hooks/useReducedMotion";
import { SPEAK_DELAY_MS } from "../logic/announcer";
import { type ChecklistRow, type Hint, hintText } from "../logic/messages";
import { nextEnabled, tabStop } from "../logic/picker";
import { buttonColors, type ButtonKind, type UiTheme } from "../theme";
import { DIALOG_ID, focusedPath, focusIfLost, markDisabled, returnFocus, scrollAbove, type WebNode } from "../web";

export type Tone = "text" | "textMuted" | "link" | "danger" | "warning" | "success" | "onPrimary";

/** Web 端的 Pressable 还会给出 hovered，React Native 的类型中没有。 */
export interface PressState { pressed: boolean; hovered?: boolean }

/** Web 端的 ref 是 DOM 节点。 */
type WebView = View & { focus(options: { preventScroll: boolean }): void };

interface KeyPress { key: string; repeat: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean; preventDefault(): void }

/** 展开到 Pressable 上，键名同 KeyboardEvent.key。Web 端的 Pressable 只有 button 角色响应空格，link 角色连回车也不响应；React Native 的类型中没有 onKeyDown，手机上不起作用。 */
export const onKeys = (actions: Readonly<Record<string, () => void>>) => ({
  onKeyDown(event: KeyPress): void {
    const action = actions[event.key];
    if (action === undefined || event.altKey || event.ctrlKey || event.metaKey) return; // Alt + ← 等是浏览器的快捷键
    event.preventDefault(); // 否则空格与方向键会滚动页面
    if (!(event.repeat && [" ", "Enter"].includes(event.key))) action(); // 按住空格与回车不反复触发
  },
});

const ARROWS = {
  y: { next: ["ArrowDown"], previous: ["ArrowUp"] },
  both: { next: ["ArrowRight", "ArrowDown"], previous: ["ArrowLeft", "ArrowUp"] },
} as const;

/** 用方向键与 Home、End 在一组控件之间移动，首尾相接，跳过不可用的。返回的函数给出第 index 项的 ref 与 onKeys 的按键；onMove 在移到另一项时调用。 */
export function useArrows(items: ReadonlyArray<{ key: string; disabled?: boolean }>, axis: keyof typeof ARROWS, onMove?: (index: number) => void) {
  const nodes = useRef<Array<View | null>>([]);
  function move(from: number, step: 1 | -1): void {
    const index = nextEnabled(items, from, step);
    if (index < 0) return;
    onMove?.(index);
    nodes.current[index]?.focus();
  }
  return (index: number) => ({
    ref(node: View | null): void {
      nodes.current[index] = node;
    },
    keys: Object.fromEntries<() => void>([
      ...ARROWS[axis].next.map((key) => [key, () => move(index + 1, 1)] as const),
      ...ARROWS[axis].previous.map((key) => [key, () => move(index - 1, -1)] as const),
      ["Home", () => move(0, 1)],
      ["End", () => move(items.length - 1, -1)],
    ]),
  });
}

interface Picker<Key extends string> { items: ReadonlyArray<{ key: Key; disabled?: boolean }>; selected: Key | undefined; onSelect(key: Key): void; disabled?: boolean }

/** 一组中选一项，返回的函数给出第 index 项的属性。Tab 只停在选中的一项，还没有选的停在第一个可用的；方向键移到哪一项就选中它。 */
function usePicker<Key extends string>({ items, selected, onSelect, disabled = false }: Picker<Key>) {
  const itemAt = useArrows(items, "both", (index) => onSelect(items[index].key));
  const stop = tabStop(items, selected);
  return (index: number) => {
    const { ref, keys } = itemAt(index);
    const pick = (): void => onSelect(items[index].key);
    const off = disabled || items[index].disabled === true;
    return {
      ref, disabled: off, onPress: pick, tabIndex: !off && index === stop ? (0 as const) : (-1 as const), ...(off ? {} : onKeys({ ...keys, " ": pick })),
    };
  };
}

/** 有边框与阴影的卡片。 */
export const cardStyle = (ui: UiTheme): ViewStyle => ({
  borderWidth: 1, borderColor: ui.border, borderRadius: 8, backgroundColor: ui.card, boxShadow: ui.cardShadow,
});

/** 上下相连的几行合成一张卡片，中间只留分隔线。 */
export const cardRowStyle = (ui: UiTheme, first: boolean, last: boolean): ViewStyle => ({
  ...cardStyle(ui),
  borderBottomWidth: last ? 1 : 0,
  borderTopLeftRadius: first ? 8 : 0, borderTopRightRadius: first ? 8 : 0, borderBottomLeftRadius: last ? 8 : 0, borderBottomRightRadius: last ? 8 : 0,
});

interface UiTextProps {
  ui: UiTheme;
  children: ReactNode;
  tone?: Tone;
  size?: number;
  bold?: boolean;
  /** 最多显示的行数，省略时全部显示。 */
  lines?: number;
  /** 作为第几级标题，读屏可以按标题跳转。不改变外观。1 级是项目，2 级是其中的分组，3 级是工作区。 */
  level?: 1 | 2 | 3;
  /** 附近获得焦点的元素被移除后，焦点放到这个标题上。1 级标题都可以。 */
  focusable?: boolean;
  /** 供输入框关联，见 Field 的 problemId。 */
  id?: string;
  testID?: string;
}

export function UiText({ ui, children, tone = "text", size = 14, bold = false, lines, level, focusable = level === 1, id, testID }: UiTextProps) {
  const fontSize = size + ui.fontOffset;
  // React Native 的类型中没有这两个属性，所以展开
  const heading = level === undefined ? {} : { "aria-level": level, ...(focusable ? { tabIndex: -1 } : {}) };
  return (
    <Text
      id={id}
      testID={testID}
      accessibilityRole={level === undefined ? undefined : "header"}
      {...heading}
      numberOfLines={lines}
      style={{ color: ui[tone], fontFamily: ui.fontFamily, fontSize, lineHeight: Math.round(fontSize * 1.45), fontWeight: bold ? "600" : "400" }}
    >
      {children}
    </Text>
  );
}

/** 与图标或控件垂直居中的一行文字，含中文时下移对齐。 */
export function Label(props: Omit<UiTextProps, "children"> & { children: string }) {
  const shift = /[\u3400-\u9fff]/.test(props.children) ? props.ui.cjkShift : 0;
  return <View style={{ flexShrink: 1, top: shift }}><UiText {...props} /></View>;
}

/** 看不见的标题：外观上不需要，但缺了它层级就不连续。 */
export const HiddenTitle = ({ ui, children }: { ui: UiTheme; children: string }) => (
  <View style={HIDDEN}><UiText ui={ui} level={2} lines={1}>{children}</UiText></View>
);

/** 横向排列，放不下时换行。 */
export function Row({ children, gap = 8 }: { children: ReactNode; gap?: number }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap }}>{children}</View>;
}

/** 几个短的勾选框排成一行，放不下时换行。勾选框自带高度，所以各行之间不留间距。label 是读屏念出的组名，看得见的标题由外面写。 */
export const CheckRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <View role="group" aria-label={label} style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 22 }}>{children}</View>
);

/** 在 Row 中把后面的控件与前面的拉开；所在行有余宽时推到最右。 */
export const Spacer = () => <View style={{ flexGrow: 1, minWidth: 12 }} />;

/** 正在进行。系统设置了减少动态效果时停住，只显示一段圆弧。 */
export function Spinner({ color }: { color: string }) {
  const isStill = useReducedMotion();
  return <ActivityIndicator size="small" color={color} animating={!isStill} hidesWhenStopped={false} />;
}

export interface ButtonProps {
  ui: UiTheme;
  label: string;
  /** 属于哪个工作区或项目，只有读屏念出，写在 label 之后。页面中有几个 label 相同的按钮时要写。 */
  owner?: string;
  onPress(): void;
  testID?: string;
  /** next 是最可能的下一步，用蓝字突出；每行或每张卡片最多一个。 */
  kind?: ButtonKind;
  /** 不显示边框与底色，用于同一行中次要的操作。大小与有边框的相同，各行可以对齐。 */
  quiet?: boolean;
  /** 显示在文字左边的 Lucide 图标名。 */
  icon?: string;
  disabled?: boolean;
  /** 正在执行：显示转圈，点击不起作用。 */
  busy?: boolean;
  /** 点击后展开或收起一块内容的，写当前是否已展开。 */
  expanded?: boolean;
  /** 占满所在行的剩余宽度。 */
  grow?: boolean;
  /** 出现时取得焦点。 */
  autoFocus?: boolean;
}

interface Press { onPress(): void; disabled?: boolean; busy?: boolean }

/** 按钮的属性。不用 Pressable 的 disabled：刚点过的按钮真正禁用后，焦点会丢失。正在执行的仍可以用 Tab 移到，不可用的跳过。 */
function useButton({ onPress, disabled = false, busy = false }: Press) {
  const ref = useRef<WebView>(null);
  const inactive = disabled || busy;
  useEffect(() => {
    if (Platform.OS === "web" && ref.current !== null) markDisabled(ref.current as unknown as WebNode, inactive);
  }, [inactive]);
  return {
    ref,
    inactive,
    props: {
      accessibilityRole: "button", accessibilityState: { disabled: inactive, busy }, onPress: inactive ? undefined : onPress, tabIndex: disabled ? -1 : 0,
      "aria-busy": busy || undefined, // 宿主的 Web 端不处理 accessibilityState；不在执行时不留这个属性
    } as const,
  };
}

export function Button({
  ui, label, owner, onPress, testID, kind = "secondary", quiet = false, icon, disabled, busy = false, expanded, grow = false, autoFocus = false,
}: ButtonProps) {
  const { ref, inactive, props } = useButton({ onPress, disabled, busy });
  useEffect(() => {
    if (autoFocus) ref.current?.focus({ preventScroll: true }); // 手机上的面板正在弹出，跟着滚动会让它停在错误的位置
  }, []);
  const primary = kind === "primary";
  const { tone, fill } = buttonColors(ui, { kind, quiet, busy });
  const flat = quiet || busy; // 执行中的没有边框与阴影，看得出点不动
  return (
    <Pressable
      ref={ref}
      testID={testID}
      {...props}
      accessibilityLabel={owner === undefined ? undefined : `${label}，${owner}`}
      aria-expanded={expanded}
      style={({ pressed, hovered = false }: PressState) => ({
        cursor: inactive ? "auto" : "pointer",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        flexGrow: grow ? 1 : 0,
        minHeight: ui.controlHeight,
        maxWidth: "100%",
        paddingHorizontal: 12,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: flat ? "transparent" : primary ? ui.primary : kind === "danger" ? ui.danger : ui.border,
        backgroundColor: hovered && !primary && !inactive ? ui.chip : fill,
        boxShadow: flat ? undefined : ui.cardShadow,
        opacity: busy ? 1 : disabled ? 0.5 : pressed ? 0.75 : hovered && primary ? 0.9 : 1,
      })}
    >
      {busy ? <Spinner color={ui[tone]} /> : icon === undefined ? null : <Icon name={icon} size={16} color={ui[tone]} />}
      <Label ui={ui} tone={tone} bold={primary}>{label}</Label>
    </Pressable>
  );
}

interface IconButtonProps {
  ui: UiTheme;
  icon: string;
  label: string;
  onPress(): void;
  testID?: string;
  busy?: boolean;
  /** 点击后打开菜单的，写菜单是否打开。 */
  menuOpen?: boolean;
}

/** 只有图标的按钮，label 是无障碍名称。宿主没有的图标名什么都不画，换图标时要看实际画面。 */
export function IconButton({ ui, icon, label, onPress, testID, busy = false, menuOpen }: IconButtonProps) {
  const { ref, props } = useButton({ onPress, busy });
  return (
    <Pressable
      ref={ref}
      testID={testID}
      {...props}
      accessibilityLabel={label}
      {...(menuOpen === undefined ? {} : { "aria-haspopup": "menu", "aria-expanded": menuOpen })}
      style={({ pressed, hovered = false }: PressState) => ({
        cursor: busy ? "auto" : "pointer",
        width: ui.controlHeight, height: ui.controlHeight, alignItems: "center", justifyContent: "center", borderRadius: 6,
        backgroundColor: hovered && !busy ? ui.chip : "transparent", opacity: pressed && !busy ? 0.75 : 1,
      })}
    >
      {busy ? <Spinner color={ui.textMuted} /> : <Icon name={icon} size={16} color={ui.textMuted} />}
    </Pressable>
  );
}

/** 只播报用户点的刷新，自动重新读取的不念。failed 时提示框会念出原因。 */
export function RefreshButton({ failed, onPress, ...button }: Omit<IconButtonProps, "icon" | "label" | "busy"> & { busy: boolean; failed: boolean }) {
  const { busy } = button;
  const [asked, setAsked] = useState(false);
  useAnnouncement(!asked || failed ? null : busy ? "正在刷新" : "刷新完成");
  // 等念完才算结束：页面依次读取两次，中间会短暂变为空闲
  useEffect(() => {
    if (!asked || busy) return;
    const timer = setTimeout(() => setAsked(false), SPEAK_DELAY_MS * 2);
    return () => clearTimeout(timer);
  }, [asked, busy]);
  return (
    <IconButton
      {...button}
      icon="RefreshCw"
      label="刷新"
      onPress={() => {
        setAsked(true);
        onPress();
      }}
    />
  );
}

/** 读取或检查时代替内容显示。很快就完成的不念。 */
export function Waiting({ ui, label }: { ui: UiTheme; label: string }) {
  const { say } = useContext(AnnouncerContext);
  useEffect(() => say(label), [label]);
  return (
    <Row>
      <Spinner color={ui.link} />
      <UiText ui={ui}>{label}</UiText>
    </Row>
  );
}

interface ChipProps {
  ui: UiTheme;
  label: string;
  icon?: string;
  /** 蓝色，用于书桌与分支。 */
  link?: boolean;
}

/** 标签。放不下时换行，不截断。 */
export function Chip({ ui, label, icon, link = false }: ChipProps) {
  const tone = link ? "link" : "textMuted";
  return (
    <View
      style={{
        flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "100%", paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6,
        backgroundColor: link ? ui.linkChip : ui.chip,
      }}
    >
      {icon === undefined ? null : <View style={{ flexShrink: 0 }}><Icon name={icon} size={13} color={ui[tone]} /></View>}
      <Label ui={ui} size={13} tone={tone}>{label}</Label>
    </View>
  );
}

export interface CheckboxProps {
  ui: UiTheme;
  label: string;
  /** 显示在 label 之下的小字。 */
  detail?: string;
  /** 要改变的内容现在的值，单行显示在右边。有它时整行是一张卡片。 */
  current?: string;
  testID: string;
  checked: boolean;
  disabled: boolean;
  onToggle(): void;
}

export function Checkbox({ ui, label, detail, current, testID, checked, disabled, onToggle }: CheckboxProps) {
  const card: ViewStyle = current === undefined ? {} : {
    minHeight: Math.max(ui.controlHeight, 42), paddingHorizontal: 12, borderWidth: 1, borderColor: ui.border, borderRadius: 8, backgroundColor: ui.card,
  };
  return (
    <Pressable
      testID={testID}
      accessibilityRole="checkbox"
      accessibilityLabel={[label, ...(detail === undefined ? [] : [detail]), ...(current === undefined ? [] : [`现在是 ${current}`])].join("，")}
      aria-checked={checked} // 宿主的 Web 端不处理 accessibilityState
      disabled={disabled}
      onPress={onToggle}
      {...(disabled ? {} : onKeys({ " ": onToggle }))}
      style={{
        flexDirection: "row", alignItems: detail === undefined ? "center" : "flex-start", gap: 8, minHeight: Math.max(ui.controlHeight, 36),
        opacity: disabled ? 0.5 : 1, ...card,
      }}
    >
      <View
        style={{
          width: 18, height: 18, marginTop: detail === undefined ? 0 : 2, alignItems: "center", justifyContent: "center", borderWidth: 1, borderRadius: 4,
          borderColor: checked ? ui.primary : ui.outline, backgroundColor: checked ? ui.primary : ui.card,
        }}
      >
        {checked ? <Icon name="Check" size={14} color={ui.onPrimary} /> : null}
      </View>
      {detail === undefined ? <Label ui={ui}>{label}</Label> : (
        <View style={{ flexShrink: 1 }}>
          <UiText ui={ui}>{label}</UiText>
          <UiText ui={ui} size={13} tone="textMuted">{detail}</UiText>
        </View>
      )}
      {current === undefined ? null : (
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", justifyContent: "flex-end" }}>
          <Label ui={ui} size={13} tone="textMuted" lines={1}>{current}</Label>
        </View>
      )}
    </Pressable>
  );
}

export interface Choice<Key extends string> { key: Key; label: string; /** 显示在 label 之下的小字。 */ detail?: string; /** 不能选，原因写在 detail 中。 */ disabled?: boolean; testID: string }

interface ChoicesProps<Key extends string> {
  ui: UiTheme;
  /** 读屏念出的名称，看得见的标题由外面写。 */
  label: string;
  items: ReadonlyArray<Choice<Key>>;
  /** 一项都没有选中时为 undefined。 */
  selected: Key | undefined;
  onSelect(key: Key): void;
  disabled?: boolean;
  /** 窄屏总是一列。 */
  columns?: 1 | 2;
  /** 上下相连成一张卡片，总是一列。用于较长的列表。 */
  joined?: boolean;
}

/** 单选。选中的用主色边框与淡底，实心蓝只留给提交按钮。Tab 只停在选中的一项，用方向键换。 */
export function Choices<Key extends string>({ ui, label, items, selected, onSelect, disabled = false, columns = 2, joined = false }: ChoicesProps<Key>) {
  const pickerAt = usePicker({ items, selected, onSelect, disabled });
  const minHeight = Math.max(ui.controlHeight, 42);
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: joined ? 0 : 8 }}
    >
      {items.map((item, index) => {
        const active = item.key === selected;
        const faded = item.disabled && !disabled ? 0.5 : 1; // 只淡化圆点与名称，detail 中的原因要看得清
        return (
          <Pressable
            key={item.key}
            testID={item.testID}
            accessibilityRole="radio"
            accessibilityLabel={item.detail === undefined ? item.label : `${item.label}，${item.detail}`}
            aria-checked={active} // 宿主的 Web 端不处理 accessibilityState
            {...pickerAt(index)}
            style={({ pressed, hovered = false }: PressState) => ({
              width: joined || columns === 1 || ui.compact ? "100%" : "49%",
              flexDirection: "row",
              alignItems: "flex-start",
              gap: 8,
              minHeight,
              paddingHorizontal: 12,
              paddingVertical: (minHeight - 24) / 2, // 一行字与边框共 24
              ...(joined ? { ...cardRowStyle(ui, index === 0, index === items.length - 1), boxShadow: undefined } : {
                borderRadius: 8,
                borderWidth: 1,
                borderColor: active ? ui.link : ui.border,
                boxShadow: active ? `inset 0 0 0 0.5px ${ui.link}` : undefined,
              }),
              backgroundColor: active ? ui.linkChip : hovered && !item.disabled ? ui.chip : ui.card,
              opacity: disabled ? 0.5 : pressed ? 0.75 : 1,
            })}
          >
            <View
              style={{
                width: 18, height: 18, marginTop: 2, flexShrink: 0, alignItems: "center", justifyContent: "center", borderWidth: 1.5, borderRadius: 9,
                borderColor: active ? ui.link : ui.outline, backgroundColor: ui.card, opacity: faded,
              }}
            >
              {active ? <View style={{ width: 9, height: 9, borderRadius: 4.5, backgroundColor: ui.link }} /> : null}
            </View>
            <View style={{ flexShrink: 1 }}>
              <View style={{ opacity: faded }}><Label ui={ui}>{item.label}</Label></View>
              {item.detail === undefined ? null : <UiText ui={ui} size={13} tone="textMuted">{item.detail}</UiText>}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

// 宿主把 TextInput 的样式写进 class，敌不过它给全部元素指定字体的规则；React Native 自己的写在元素上。宿主在 Web 端没有另加行为，手机上仍要用它的，否则键盘会盖住面板
const Input = Platform.OS === "web" ? WebTextInput : TextInput;

export interface FieldProps {
  ui: UiTheme;
  label: string;
  value: string;
  /** 省略时只读。 */
  onChangeText?(text: string): void;
  testID?: string;
  placeholder?: string;
  hint?: string;
  /** 填写的内容为什么不合法，用红字代替 hint。同时写在对话框底栏的，读屏只念一遍。 */
  error?: string | null;
  /** 原因写在别处（对话框底栏或 Notice）时那里的 id。只在能确定是这一项填错了、而且还没有改过时给出。 */
  problemId?: string;
  multiline?: boolean;
  disabled?: boolean;
  /** 出现时取得焦点，用于点开之后才有的第一项。只用于 Web 端：手机上会弹出键盘。 */
  autoFocus?: boolean;
}

export function Field({ ui, label, value, onChangeText, testID, placeholder, hint, error = null, problemId, multiline = false, disabled = false, autoFocus = false }: FieldProps) {
  useAnnouncement(error);
  const noteId = useId();
  const describedBy = [problemId, error !== null || hint ? noteId : undefined].filter((id) => id !== undefined).join(" ");
  // React Native 的类型中没有这两个属性，所以展开；手机上不起作用
  const notes = { "aria-describedby": describedBy || undefined, "aria-invalid": error !== null || problemId !== undefined || undefined };
  const view = useRef<View>(null);
  const reveal = useContext(RevealContext);
  useEffect(() => {
    if (!autoFocus || Platform.OS !== "web") return;
    (view.current as WebNode | null)?.querySelector("input, textarea")?.focus({ preventScroll: true });
    reveal(view.current);
  }, []);
  return (
    <View ref={view} style={{ gap: 4 }}>
      <UiText ui={ui} size={13} bold>{label}</UiText>
      {onChangeText ? (
        <Input
          testID={testID}
          accessibilityLabel={label}
          {...notes}
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={ui.textMuted}
          editable={!disabled}
          multiline={multiline}
          // 默认按回车会失去焦点；手机上要靠它收起键盘
          blurOnSubmit={Platform.OS === "web" ? false : undefined}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            minHeight: multiline ? 84 : Math.max(ui.controlHeight, 36),
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderWidth: 1,
            borderColor: ui.outline,
            borderRadius: 6,
            backgroundColor: ui.card,
            color: ui.text,
            fontFamily: ui.fontFamily,
            fontSize: 14 + ui.fontOffset,
            textAlignVertical: multiline ? "top" : "center",
            opacity: disabled ? 0.5 : 1,
          }}
        />
      ) : (
        <UiText ui={ui} testID={testID}>{value}</UiText>
      )}
      {error !== null ? <UiText ui={ui} id={noteId} tone="danger" size={12}>{error}</UiText> : hint ? <UiText ui={ui} id={noteId} tone="textMuted" size={12}>{hint}</UiText> : null}
    </View>
  );
}

export type NoticeTone = "info" | "danger" | "warning" | "success";

const NOTICE_ICON: Record<NoticeTone, string> = { info: "Info", danger: "CircleAlert", warning: "TriangleAlert", success: "CircleCheck" };

const noticeStyle = ({ tones }: UiTheme, tone: NoticeTone): ViewStyle => ({
  paddingHorizontal: 12, paddingVertical: 10, borderWidth: 1, borderColor: tones[tone].line, borderRadius: 8, backgroundColor: tones[tone].fill,
});

interface NoticeProps {
  ui: UiTheme;
  tone?: NoticeTone;
  /** 供输入框关联，见 Field 的 problemId。 */
  id?: string;
  testID?: string;
  /** 出现时读屏念出的文字，默认是 children 中的字符串。null 不念：别处已经念过。danger 总是念出全部内容。 */
  spoken?: string | null;
  children: ReactNode;
}

/** 图标与底色区分性质；字符串按正文显示，danger 用红字。 */
export function Notice({ ui, tone = "info", id, testID, children, spoken = typeof children === "string" ? children : undefined }: NoticeProps) {
  const isAlert = tone === "danger" && spoken !== null;
  useAnnouncement(isAlert ? null : spoken ?? null);
  return (
    <View id={id} testID={testID} accessibilityRole={isAlert ? "alert" : undefined} style={{ flexDirection: "row", gap: 8, ...noticeStyle(ui, tone) }}>
      <View style={{ paddingTop: 3 }}><Icon name={NOTICE_ICON[tone]} size={16} color={ui.tones[tone].mark} /></View>
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        {typeof children === "string" ? <UiText ui={ui} tone={tone === "danger" ? "danger" : "text"}>{children}</UiText> : children}
      </View>
    </View>
  );
}

interface NoticeGroupProps { ui: UiTheme; tone: NoticeTone; title: string; testID?: string; children: ReactNode }

/** 有标题的提示框，其中逐项列出内容。它不是刚发生的事，所以不作为 alert 播报。 */
export function NoticeGroup({ ui, tone, title, testID, children }: NoticeGroupProps) {
  return (
    <View testID={testID} style={{ gap: 8, ...noticeStyle(ui, tone) }}>
      <UiText ui={ui} tone={tone === "danger" ? "danger" : "text"} bold>{title}</UiText>
      {children}
    </View>
  );
}

/** 展开与收起一长串内容的按钮，放在内容之前：展开几千项之后仍在原处。 */
export const FoldButton = ({ ui, open, total, onToggle, testID, owner }: { ui: UiTheme; open: boolean; total: string; onToggle(): void; testID: string; owner: string }) => (
  <Button ui={ui} quiet icon={open ? "ChevronUp" : "ChevronDown"} label={open ? "收起" : `显示全部 ${total}`} owner={owner} testID={testID} onPress={onToggle} expanded={open} />
);

/** 清单中的一行多于这么多项时，先只列出前几项。 */
const FOLD_OVER = 20;
const FOLD_SHOWN = 5;

function ChecklistItems({ ui, items, owner, testID }: { ui: UiTheme; items: readonly string[]; owner: string; testID: string }) {
  const [open, setOpen] = useState(false);
  const isLong = items.length > FOLD_OVER;
  return (
    <>
      {isLong ? (
        // 按钮比一行字高，多出的用负的外边距抵消，才能与右边的去向对齐
        <View style={{ flexDirection: "row", marginLeft: -12, marginVertical: (24 - ui.controlHeight) / 2 }}>
          <FoldButton ui={ui} open={open} total={`${items.length} 项`} owner={owner} testID={testID} onToggle={() => setOpen(!open)} />
        </View>
      ) : null}
      {(isLong && !open ? items.slice(0, FOLD_SHOWN) : items).map((item, index) => <UiText key={index} ui={ui}>{item}</UiText>)}
      {isLong && !open ? <UiText ui={ui} tone="textMuted">……</UiText> : null}
    </>
  );
}

interface ChecklistProps { ui: UiTheme; rows: readonly ChecklistRow[]; testID: string; /** 左边只有简短的名称，右边多占一些。 */ wideFate?: boolean }

/** 左边列出内容，右边写去向。每行的 testID 为 `<testID>-row-<kind>`。 */
export function Checklist({ ui, rows, testID, wideFate = false }: ChecklistProps) {
  // 390 宽的窗口中，两列都刚好放得下最常见的一行
  const fateWidth = wideFate ? { width: "55%", maxWidth: 210 } as const : { width: "39%", maxWidth: 150 } as const;
  return (
    <View style={{ borderWidth: 1, borderColor: ui.border, borderRadius: 8 }}>
      {rows.map(({ kind, items, fate, detail }, row) => (
        <View
          key={kind}
          testID={`${testID}-row-${kind}`}
          style={{ flexDirection: "row", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: row === 0 ? 0 : 1, borderColor: ui.border }}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <ChecklistItems ui={ui} items={items} owner={fate} testID={`${testID}-fold-${kind}`} />
            {detail === undefined ? null : <UiText ui={ui} size={13} tone="textMuted">{detail}</UiText>}
          </View>
          <View style={fateWidth}><UiText ui={ui} tone="textMuted">{fate}</UiText></View>
        </View>
      ))}
    </View>
  );
}

// ---- 对话框 ----

/** 宿主 Modal.Content 的内边距，底栏要越过它才能占满宽度。 */
const BODY_PADDING = 24;
/** 与宿主 Modal.Content 中各项的间距相同。 */
const BODY_GAP = 16;
// React Native 的样式类型中没有 sticky。只有 Web 端支持，手机上底栏留在内容的末尾
const STICKY = (Platform.OS === "web" ? { position: "sticky", bottom: 0 } : {}) as unknown as ViewStyle;

/** 把内容中的一个节点滚动到底栏之上，由 Dialog 给出。 */
const RevealContext = createContext<(node: unknown) => void>(() => undefined);

/** 提交之后才出现的内容，放在对话框的最后。没有内容时整个卸载：再次提交后又出现同样高的提示，也算重新出现。 */
export const Outcome = ({ children }: { children: ReactNode }) =>
  Children.toArray(children).length === 0 ? null : <OutcomeBody>{children}</OutcomeBody>;

/** 按钮固定在底部，提示却可能在看不见的地方，所以出现与变长时滚动过去。 */
function OutcomeBody({ children }: { children: ReactNode }) {
  const reveal = useContext(RevealContext);
  const view = useRef<View>(null);
  const height = useRef(0);
  return (
    <View
      ref={view}
      style={{ gap: BODY_GAP }}
      onLayout={({ nativeEvent: { layout } }) => {
        if (layout.height > height.current) reveal(view.current);
        height.current = layout.height;
      }}
    >
      {children}
    </View>
  );
}

/** 底栏中的按钮。testID 同时是 key：各阶段都在的按钮不会重新创建，焦点不丢。 */
export type DialogAction = Omit<ButtonProps, "ui" | "testID"> & { testID: string };

interface DialogFooterProps {
  ui: UiTheme;
  hint: ReactNode;
  hintId?: string;
  actions: readonly DialogAction[];
  bar: Ref<View>;
  focusKeeper: ReturnType<typeof useFocusKeeper>;
}

/** 固定在对话框底部。hint 写在左边，与按钮放不下一行时单独占一行；窄屏总是单独一行，主要操作占满剩余宽度。 */
function DialogFooter({ ui, hint, hintId, actions, bar, focusKeeper }: DialogFooterProps) {
  return (
    <View
      ref={bar}
      {...focusKeeper}
      style={[{
        flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: "auto", marginHorizontal: -BODY_PADDING,
        paddingHorizontal: BODY_PADDING, paddingVertical: 12, borderTopWidth: 1, borderColor: ui.border, backgroundColor: ui.surface,
      }, STICKY]}
    >
      {hint === null ? null : (
        <View style={{ flexGrow: 1, maxWidth: "100%", minWidth: ui.compact ? "100%" : undefined }}><UiText ui={ui} id={hintId} size={13}>{hint}</UiText></View>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexGrow: ui.compact ? 1 : 0, maxWidth: "100%", marginLeft: ui.compact ? 0 : "auto" }}>
        {actions.map((action, index) => (
          <Button key={action.testID} ui={ui} {...action} grow={ui.compact && index > 0 && index === actions.length - 1} />
        ))}
      </View>
    </View>
  );
}

/** 内容卸载时通知，用来发现宿主已经收起了面板。 */
function MountWatch({ onChange }: { onChange(mounted: boolean): void }) {
  useEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, []);
  return null;
}

export interface DialogProps {
  ui: UiTheme;
  title: string;
  open: boolean;
  onClose(): void;
  closeTestID: string;
  closeLabel?: string;
  /** 提交按钮为什么不可用。 */
  hint?: Hint | null;
  /** 供输入框关联 hint，见 Field 的 problemId。 */
  hintId?: string;
  /** 排在「关闭」之后，主要操作放在最后。 */
  actions?: readonly DialogAction[];
  /** 有填过、但还没有成功提交的内容：关闭之前先在底栏确认。 */
  dirty?: boolean;
  children: ReactNode;
}

const DISCARD_HINT = "已填写的内容不会保留";

/** 对话框的外壳。Modal 的内容取不到外面的 context，断线提示需要的 host 在外面读取再带进去。 */
export function Dialog({ ui, title, open, onClose, closeTestID, closeLabel = "关闭", hint = null, hintId, actions = [], dirty = false, children }: DialogProps) {
  const hostId = useContext(HostIdContext);
  // resumed 是确认时选了「继续填写」，之后焦点放回「关闭」
  const [phase, setPhase] = useState<"filling" | "confirming" | "resumed">("filling");
  // 手机上的面板先自己收起，再通知关闭；之后 open 一直为 true，宿主也不会再弹出它。拦下关闭而内容已卸载的，换 key 重新弹出
  const [mounted, setMounted] = useState(false);
  const [kept, setKept] = useState(false);
  const [revision, setRevision] = useState(0);
  const bar = useRef<View>(null);
  const [opener] = useState(() => (Platform.OS === "web" ? focusedPath() : null)); // 宿主打开后会移走焦点，所以在第一次渲染时取
  // 从页面顶部的提示重新打开时，焦点所在的提示同时被移除，先回到 opener，与第一次打开时相同
  useLayoutEffect(() => {
    if (open && opener !== null) focusIfLost(opener);
  }, [open]);
  // 请求途中关闭的只隐藏、没有卸载，也要归还
  useEffect(() => (open && opener !== null ? () => returnFocus(opener) : undefined), [open]);
  const announcer = useContext(AnnouncerContext);
  useAnnouncement(!open ? null : phase === "confirming" ? DISCARD_HINT : hintText(hint));
  // 按钮随阶段更换，内容也会换掉：焦点所在的被移除后，放到底栏的第一个按钮
  const focusKeeper = useFocusKeeper(() => (bar.current as WebNode | null)?.querySelector("button") ?? null);
  useEffect(() => {
    if (!kept || mounted) return;
    setKept(false);
    setRevision((current) => current + 1);
  }, [kept, mounted]);

  // 关闭之后才失败的，页面据此写「继续填写」还是「重新打开」。在绘制之前更新，按钮的文字不会闪一下
  const { onFilled } = useContext(SubmissionContext);
  useLayoutEffect(() => onFilled(dirty), [dirty]);

  /** 按钮、右上角的 ×、Esc、点遮罩与下拉都走这里。 */
  function requestClose(): void {
    if (!dirty) {
      onClose();
      return;
    }
    setPhase("confirming");
    setKept(true);
  }

  /** 手机上底栏不固定，不会盖住内容。 */
  function reveal(node: unknown): void {
    if (Platform.OS === "web" && bar.current !== null && node !== null) scrollAbove(bar.current as unknown as WebNode, node as WebNode);
  }
  // 用 Tab 或方向键移到的控件，浏览器只滚动到刚好露出，会被底栏盖住
  const onKeyUp = { onKeyUp: ({ target }: { target: unknown }) => reveal(target) };

  // 确认时又改回了原来的内容；或已经隐藏，再打开时从头开始
  if ((phase === "confirming" && !dirty) || (phase !== "filling" && !open)) setPhase("filling");
  const footer = phase === "confirming"
    ? {
        hint: <UiText ui={ui} size={13} bold>{DISCARD_HINT}</UiText>,
        actions: [
          { kind: "danger", label: "放弃并关闭", testID: "polydesk-dialog-discard", onPress: onClose },
          { label: "继续填写", testID: "polydesk-dialog-keep", onPress: () => setPhase("resumed"), autoFocus: true },
        ] satisfies DialogAction[],
      }
    : {
        hint: hint === null || typeof hint === "string" ? hint : <>{`还需${hint.action}：`}<UiText ui={ui} size={13} bold>{hint.what}</UiText></>,
        actions: [{ label: closeLabel, testID: closeTestID, onPress: requestClose, autoFocus: phase === "resumed" }, ...actions],
      };
  return (
    <Modal key={revision} title={title} open={open} onOpenChange={(next) => (next ? undefined : requestClose())}>
      <Modal.Content contentContainerStyle={{ paddingBottom: 0 }}>
        <HostIdContext.Provider value={hostId}>
          <AnnouncerContext.Provider value={announcer}>
            <LiveRegion />
            <MountWatch onChange={setMounted} />
            <RevealContext.Provider value={reveal}>
              <View testID={DIALOG_ID} {...onKeyUp} {...focusKeeper} style={{ gap: BODY_GAP }}>{children}</View>
            </RevealContext.Provider>
            <DialogFooter ui={ui} bar={bar} focusKeeper={focusKeeper} hintId={phase === "confirming" ? undefined : hintId} {...footer} />
          </AnnouncerContext.Provider>
        </HostIdContext.Provider>
      </Modal.Content>
    </Modal>
  );
}

export interface ConfirmBodyProps {
  ui: UiTheme;
  message: string;
  confirmLabel: string;
  confirmTestID: string;
  onConfirm(): void;
  onCancel(): void;
  busy: boolean;
  error: string | null;
}

/** 页面中的确认。按钮的顺序与对话框的底栏相同；对话框中的确认用底栏，不用它。 */
export function ConfirmBody({ ui, message, confirmLabel, confirmTestID, onConfirm, onCancel, busy, error }: ConfirmBodyProps) {
  return (
    <View style={{ gap: 16 }}>
      <UiText ui={ui}>{message}</UiText>
      {error === null ? null : <Notice ui={ui} tone="danger">{error}</Notice>}
      <Row>
        <Button ui={ui} label="取消" onPress={onCancel} />
        <Button ui={ui} kind="danger" label={confirmLabel} testID={confirmTestID} onPress={onConfirm} busy={busy} />
      </Row>
    </View>
  );
}
