// 按起止编号新建工作区，也可以对已有编号重跑。只处理一张残缺书桌的是 RepairDialog。
import { type ReactNode, useId, useState } from "react";
import { nextRange, parseRange, rangeText } from "../logic/expand";
import { Button, Dialog, Field, Row, UiText } from "./controls";
import { ExpandProgress, TemplateOptions, useExpandJob } from "./ExpandJob";
import type { PoolDialogProps } from "./types";

const PLUS_COUNT = 5;

export function ExpandDialog({ open, onClose, pool, ui, onJobStarted }: PoolDialogProps): ReactNode {
  const job = useExpandJob({ pool, onJobStarted, name: "新建工作区" });
  const [opened] = useState(() => rangeFields(nextRange(pool.desks, 1)));
  const [range, setRange] = useState(opened);
  const parsed = parseRange(range.start, range.end);
  const hintId = useId();
  const problemOf = (field: "start" | "end"): string | undefined => (!parsed.ok && parsed.wrong.includes(field) ? hintId : undefined);
  const last = job.succeeded === null ? opened : rangeFields(job.succeeded); // 成功之后，编号又改过才是新填的
  const { hint, actions } = job.footer({
    kind: "primary", label: "新建", testID: "polydesk-expand-submit", busy: job.busy === "expand", disabled: job.locked || !parsed.ok,
    onPress: () => (parsed.ok ? job.start({ startIndex: parsed.startIndex, endIndex: parsed.endIndex }) : undefined),
  });

  return (
    <Dialog
      ui={ui}
      title={`新建工作区：${pool.name}`}
      open={open}
      onClose={onClose}
      closeTestID="polydesk-expand-close"
      dirty={!job.submitted && (range.start !== last.start || range.end !== last.end || Object.keys(job.chosen).length > 0)}
      hint={hint ?? (parsed.ok ? null : parsed.message)}
      hintId={hintId}
      actions={actions}
    >
      <Row gap={12}>
        <Field
          ui={ui} label="起始编号" testID="polydesk-expand-start" value={range.start} disabled={job.locked} autoFocus={!ui.compact} problemId={problemOf("start")}
          onChangeText={(start) => setRange((current) => ({ ...current, start }))}
        />
        <Field
          ui={ui} label="结束编号" testID="polydesk-expand-end" value={range.end} disabled={job.locked} problemId={problemOf("end")}
          onChangeText={(end) => setRange((current) => ({ ...current, end }))}
        />
      </Row>
      <Row>
        <Button
          ui={ui} label={`+${PLUS_COUNT} 个工作区`} testID="polydesk-expand-plus5" disabled={job.locked}
          onPress={() => setRange(rangeFields(nextRange(pool.desks, PLUS_COUNT)))}
        />
        {parsed.ok ? <UiText ui={ui} size={13}>{rangeText(pool, parsed.startIndex, parsed.endIndex)}</UiText> : null}
      </Row>
      <TemplateOptions ui={ui} job={job} testID="polydesk-expand" />
      <ExpandProgress ui={ui} job={job} />
    </Dialog>
  );
}

const rangeFields = ({ startIndex, endIndex }: { startIndex: number; endIndex: number }): { start: string; end: string } => ({
  start: String(startIndex), end: String(endIndex),
});
