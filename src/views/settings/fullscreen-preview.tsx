import { useT } from "@/lib/i18n";
import { PlayerPreviewFrame } from "./player-preview-frame";

export function FullscreenPreview(_props: { mode?: string } = {}) {
  const t = useT();
  return (
    <PlayerPreviewFrame
      windowed={false}
      note={t("Covers everything. The taskbar is hidden.")}
      imagePosition="center top"
      sampleIndex={16}
    />
  );
}
