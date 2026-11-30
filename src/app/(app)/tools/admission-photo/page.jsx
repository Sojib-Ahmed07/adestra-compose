// src/app/(app)/tools/admission-photo/page.jsx
import { PageHeader } from "@/components/ui/misc";
import { AdmissionPhotoTool } from "@/components/tools/admission-photo";
import { getTool } from "@/lib/tools";

const tool = getTool("admission-photo");
export const metadata = { title: tool.name };

export default function Page() {
    return (
        <>
            <PageHeader title={tool.name} bangla={tool.bangla} description={tool.description} />
            <AdmissionPhotoTool />
        </>
    );
}