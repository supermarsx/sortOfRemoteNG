"use client";

import { LaunchScreen } from "../src/components/app/LaunchScreen";
import dynamic from "next/dynamic";
import { perfMark } from "../src/utils/perf/metrics";

const App = dynamic(
  async () => {
    perfMark("startup:request");
    const app = await import("../src/App");
    perfMark("startup:module");
    return app;
  },
  {
    ssr: false,
    loading: () => <LaunchScreen />,
  },
);

export default function Home() {
  return <App />;
}
