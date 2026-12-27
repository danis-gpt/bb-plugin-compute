import { definePluginApp, type ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import { ComputeThread } from "./ui.js";

function ThreadCompute(props: ExperimentalThreadHeaderRowProps) {
  // A pane can switch threads without unmounting its slot. Never carry a
  // disclosure, cancellation acknowledgement or old result into another thread.
  return <ComputeThread key={props.threadId} {...props} />;
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderRow({
    id: "compute-status",
    order: 50,
    component: ThreadCompute,
  });
});
