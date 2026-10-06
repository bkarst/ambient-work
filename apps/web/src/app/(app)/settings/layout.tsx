import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SettingsNav } from "@/components/settings-form";
import { getViewer, isOrgAdmin, seesSettings } from "@/lib/viewer";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const viewer = await getViewer();
  // Settings exist only for people who administer something; to everyone else the address is not there.
  if (!seesSettings(viewer)) notFound();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SettingsNav orgAdmin={isOrgAdmin(viewer)} />
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 overflow-y-auto px-6 py-6">{children}</div>
    </div>
  );
}
