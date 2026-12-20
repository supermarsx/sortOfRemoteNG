import React from "react";
import { LaunchScreen } from "./LaunchScreen";
import { useTranslation } from "react-i18next";
import { useSplashScreen } from "../../hooks/window/useSplashScreen";
import { nativeBrowserOcclusion } from "../../hooks/protocol/useOriginBrowserOverlays";

interface SplashScreenProps {
  isLoading: boolean;
  progress: number;
  status: string;
  onLoadComplete?: () => void;
}

export const SplashScreen: React.FC<SplashScreenProps> = ({
  isLoading,
  progress,
  status,
  onLoadComplete,
}) => {
  const { t } = useTranslation();
  const mgr = useSplashScreen(isLoading, progress, status, onLoadComplete);

  if (!mgr.shouldShow) return null;

  return (
    <div
      data-testid="splash-screen"
      {...nativeBrowserOcclusion("blocking")}
      className="fixed inset-0 z-[9999]"
    >
      <LaunchScreen
        status={mgr.status}
        progress={mgr.progress}
        leaving={mgr.fadeOut}
        tagline={t("app.tagline", "Remote Connection Manager")}
      />
    </div>
  );
};

export default SplashScreen;
