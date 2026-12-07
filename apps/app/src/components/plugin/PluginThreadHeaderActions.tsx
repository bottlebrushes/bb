import { useIsCompactViewport } from "@bb/shared-ui/hooks/use-compact-viewport";
import { PluginSlotMount } from "./PluginSlotMount";
import { usePluginSlotKind } from "@/lib/plugin-slots";

export function PluginThreadHeaderActions({
  threadId,
  projectId,
}: {
  threadId: string;
  projectId: string;
}) {
  const threadHeaderActions = usePluginSlotKind("threadHeaderActions");
  const isCompactViewport = useIsCompactViewport();

  if (threadHeaderActions.length === 0) return null;

  return (
    <>
      {threadHeaderActions.map((slot) => {
        const Component = slot.component;
        return (
          <PluginSlotMount
            key={`${slot.pluginId}/${slot.id}/${slot.generation}/${threadId}`}
            pluginId={slot.pluginId}
            slotKind="threadHeaderAction"
            slotId={slot.id}
            instanceId={threadId}
            crashFallback={null}
          >
            {/* Shrinks when the header is crowded: a chip that truncates its
                label narrows instead of overlapping the title. */}
            <span
              role="group"
              aria-label={slot.title}
              className="flex max-h-7 min-w-0 max-w-64 shrink items-center [&>*]:min-w-0"
            >
              <Component
                threadId={threadId}
                projectId={projectId}
                isCompactViewport={isCompactViewport}
              />
            </span>
          </PluginSlotMount>
        );
      })}
    </>
  );
}
