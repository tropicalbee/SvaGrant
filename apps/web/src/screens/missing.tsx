import { Actions } from "@/components/app/actions";
import { ResultPanel } from "@/components/app/result-panel";

export default function Missing() {
  return (
    <ResultPanel
      icon="no"
      title="This page does not exist"
      text="The address may have a typing mistake, or the page has moved."
    >
      <Actions yes={{ label: "Go to my visits", href: "#/visits" }} />
    </ResultPanel>
  );
}
