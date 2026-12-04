// src/app/(app)/tools/doc-scan/page.jsx
import { PageHeader } from "@/components/ui/misc";
import { DocScanTool } from "@/components/tools/doc-scan";
import { getTool } from "@/lib/tools";

const tool = getTool("doc-scan");
export const metadata = { title: tool.name };

export default function Page() {
    return (
        <>
            <PageHeader title={tool.name} bangla={tool.bangla} description={tool.description} />
            <DocScanTool />
        </>
    );
}