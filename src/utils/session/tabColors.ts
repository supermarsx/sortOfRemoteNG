export const DEFAULT_TAB_COLORS = [
  { name: "Red", value: "#ef4444" },
  { name: "Orange", value: "#f97316" },
  { name: "Yellow", value: "#eab308" },
  { name: "Green", value: "#22c55e" },
  { name: "Teal", value: "#14b8a6" },
  { name: "Blue", value: "#3b82f6" },
  { name: "Violet", value: "#8b5cf6" },
  { name: "Pink", value: "#ec4899" },
  { name: "Slate", value: "#6b7280" },
  { name: "Purple", value: "#a855f7" },
  { name: "Cyan", value: "#06b6d4" },
];

export const isTabColor = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length === 7 &&
  /^#[0-9a-f]{6}$/i.test(value);

export function tabColorPresets(configured: unknown) {
  const labelByColor = new Map(
    DEFAULT_TAB_COLORS.map(({ name, value }) => [value, name]),
  );
  const values = new Set([
    ...(Array.isArray(configured)
      ? configured.filter(isTabColor).map((value) => value.toLowerCase())
      : []),
    ...labelByColor.keys(),
  ]);
  return [...values].slice(0, DEFAULT_TAB_COLORS.length).map((value) => ({
    name: labelByColor.get(value) ?? value,
    value,
  }));
}
