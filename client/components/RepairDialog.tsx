// 补全残缺的书桌，或重建目录丢失的书桌。请求与新建工作区相同，起止编号都是这一张。
import { type ReactNode, useState } from "react";
import { View } from "react-native";
import { repairPlan } from "../logic/repair";
import { Checklist, Dialog, Notice, UiText } from "./controls";
import { ExpandProgress, TemplateOptions, useExpandJob } from "./ExpandJob";
import type { DeskDialogProps } from "./types";

export function RepairDialog({ open, onClose, pool, desk, ui, onJobStarted }: DeskDialogProps): ReactNode {
  // 用户确认的是打开时的情况，不随页面重新读取而变化；从提示中重新打开时重新列出
  const [{ verb, rows, notes, blocked }, setPlan] = useState(() => repairPlan(desk, pool.repos));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setPlan(repairPlan(desk, pool.repos));
  }
  const job = useExpandJob({ pool, onJobStarted, name: `${verb}工作区（${desk.name}）`, label: verb });
  // 根目录文件不同而没有覆盖等情况，改了勾选还要再执行一次
  const isDone = job.succeeded !== null && job.problems.length === 0;
  const { hint, actions } = job.footer({
    kind: "primary", label: verb, testID: "polydesk-repair-submit", busy: job.busy === "expand", disabled: job.locked,
    onPress: () => job.start({ startIndex: desk.index, endIndex: desk.index }),
  });

  return (
    <Dialog
      ui={ui}
      title={`${verb}工作区：${desk.name}`}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-repair-close"
      hint={hint}
      actions={isDone ? [] : actions}
    >
      {blocked.length === 0 ? null : (
        <Notice ui={ui} tone="warning" testID="polydesk-repair-blocked">
          {`${blocked.join("、")} 无法自动处理。请按下表中的原因处理后再点「${verb}」，在此之前不会改动该工作区的任何仓库`}
        </Notice>
      )}
      <View style={{ gap: 8 }}>
        <Checklist ui={ui} rows={rows} testID="polydesk-repair" wideFate />
        {notes === "" ? null : <UiText ui={ui} size={13} tone="textMuted" testID="polydesk-repair-notes">{notes}</UiText>}
      </View>
      <TemplateOptions ui={ui} job={job} testID="polydesk-repair" />
      <ExpandProgress ui={ui} job={job} />
    </Dialog>
  );
}
