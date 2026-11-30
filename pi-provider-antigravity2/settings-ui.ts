import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { SettingItem, SettingsListTheme } from "@earendil-works/pi-tui";
import { loadProviderConfig, updateProviderConfig } from "./json-store.ts";
import { defaultConfigFile } from "./paths.ts";
import type { ProviderFileConfig, SettingsFieldDef, SettingsUiDeps } from "./ports.ts";

export type { SettingsFieldDef, SettingsUiDeps };

/**
 * Returns the displayed current value for a setting field.
 */
export function fieldDisplayValue(
  config: ProviderFileConfig | undefined,
  field: SettingsFieldDef,
): string {
  const raw = config?.settings?.[field.key];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return field.defaultValue ?? "unset";
}

/**
 * Persists a single setting field value into the config file.
 */
export function saveSettingValue(field: SettingsFieldDef, value: string, file: string): boolean {
  return updateProviderConfig(file, (config) => {
    const settings =
      config.settings && typeof config.settings === "object" && !Array.isArray(config.settings)
        ? config.settings
        : {};
    settings[field.key] = value;
    config.settings = settings;
  });
}

/**
 * Saves a setting field and invokes its `onChange` hook on success.
 */
export async function applySettingValue(
  field: SettingsFieldDef,
  value: string,
  file: string,
  ctx: ExtensionCommandContext,
): Promise<boolean> {
  if (!saveSettingValue(field, value, file)) {
    return false;
  }
  await field.onChange?.(ctx, value);
  return true;
}

function writeFailedMessage(file: string): string {
  return `Failed to write ${file}. If the file is not valid JSON, fix or delete it.`;
}

/**
 * Converts SettingsFieldDef entries into Pi TUI SettingItem records.
 */
export function buildSettingsItems(
  config: ProviderFileConfig | undefined,
  fields: readonly SettingsFieldDef[],
): SettingItem[] {
  return fields.map((f) => ({
    id: f.key,
    label: f.label,
    description: f.description,
    currentValue: fieldDisplayValue(config, f),
    values: [...f.options],
  }));
}

async function resolveSettingsListTheme(
  theme: Theme,
  uiDeps?: SettingsUiDeps,
): Promise<SettingsListTheme> {
  if (uiDeps?.getSettingsListTheme) {
    return uiDeps.getSettingsListTheme();
  }
  try {
    const pi = await import("@earendil-works/pi-coding-agent");
    if (typeof pi.getSettingsListTheme === "function") {
      return pi.getSettingsListTheme();
    }
  } catch {
    // Fallback below.
  }
  return {
    label: (text, selected) => (selected ? theme.fg("accent", text) : text),
    value: (text, selected) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
    description: (text) => theme.fg("dim", text),
    cursor: theme.fg("accent", "-> "),
    hint: (text) => theme.fg("dim", text),
  };
}

/**
 * Opens interactive TUI or prompt-based settings selector for Antigravity fields.
 */
export async function openSettings(
  ctx: ExtensionCommandContext,
  fields: readonly SettingsFieldDef[],
  options?: { file?: string; uiDeps?: SettingsUiDeps },
): Promise<void> {
  const file = options?.file ?? defaultConfigFile();
  if (ctx.mode === "tui" && ctx.hasUI) {
    await openSettingsDialog(ctx, fields, file, options?.uiDeps);
    return;
  }

  const config = loadProviderConfig(file);
  if (!ctx.hasUI) {
    const text =
      fields.map((f) => `${f.label}: ${fieldDisplayValue(config, f)}`).join("\n") +
      `\nEdit ${file} to change.`;
    console.log(text);
    return;
  }

  let field = fields[0];
  if (!field) return;
  if (fields.length > 1) {
    const labels = fields.map((f) => `${f.label} (current: ${fieldDisplayValue(config, f)})`);
    const choice = await ctx.ui.select("Antigravity settings", labels);
    if (!choice) return;
    const found = fields[labels.indexOf(choice)];
    if (!found) return;
    field = found;
  }

  const picked = await ctx.ui.select(
    `${field.label} (current: ${fieldDisplayValue(config, field)})`,
    [...field.options],
  );
  if (!picked || !field.options.includes(picked)) return;

  if (await applySettingValue(field, picked, file, ctx)) {
    ctx.ui.notify(`${field.label} set to ${picked}.`, "info");
  } else {
    ctx.ui.notify(writeFailedMessage(file), "error");
  }
}

async function openSettingsDialog(
  ctx: ExtensionCommandContext,
  fields: readonly SettingsFieldDef[],
  file: string,
  uiDeps?: SettingsUiDeps,
): Promise<void> {
  let createSettingsList = uiDeps?.createSettingsList;
  if (!createSettingsList) {
    const { SettingsList } = await import("@earendil-works/pi-tui");
    createSettingsList = (items, maxVisible, themeObj, onChange, onCancel) =>
      new SettingsList(items, maxVisible, themeObj, onChange, onCancel);
  }

  await ctx.ui.custom<void>(async (tui, theme, _kb, done) => {
    const config = loadProviderConfig(file);
    const items = buildSettingsItems(config, fields);
    const prepared = fields.map((field) => field.prepare?.(ctx));

    const paintPreview = (field: SettingsFieldDef, value: string) => {
      const item = items.find((i) => i.id === field.key);
      if (!item) return;
      const base = field.description ?? "";
      const sample = field.renderPreview?.(value, ctx, theme);
      const head = sample && base ? `${base}: ${sample}` : (sample ?? base);
      const note = field.optionNotes?.[value];
      item.description = note ? `${head}\n\n${value}: ${note}` : head;
    };

    for (const field of fields) {
      paintPreview(field, fieldDisplayValue(config, field));
    }

    const listTheme = await resolveSettingsListTheme(theme, uiDeps);
    const list = createSettingsList!(
      items,
      Math.min(items.length, 10),
      listTheme,
      (id, newValue) => {
        const field = fields.find((f) => f.key === id);
        if (!field) return;
        list.invalidate();
        tui.requestRender();
        void applySettingValue(field, newValue, file, ctx).then((saved) => {
          if (!saved) {
            list.updateValue(field.key, fieldDisplayValue(loadProviderConfig(file), field));
            ctx.ui.notify(writeFailedMessage(file), "error");
            list.invalidate();
            tui.requestRender();
            return;
          }
          paintPreview(field, newValue);
          list.invalidate();
          tui.requestRender();
        });
      },
      () => done(),
    );

    fields.forEach((field, i) => {
      void prepared[i]
        ?.catch(() => {})
        .then(() => {
          const item = items.find((it) => it.id === field.key);
          if (item) paintPreview(field, item.currentValue);
          list.invalidate();
          tui.requestRender();
        });
    });

    const border = {
      render: (width: number) => [theme.fg("border", "─".repeat(Math.max(1, width)))],
    };

    return {
      render: (width: number) => [
        ...border.render(width),
        ...list.render(width),
        ...border.render(width),
      ],
      handleInput: (data: string) => list.handleInput(data),
      invalidate: () => list.invalidate(),
    };
  });
}
