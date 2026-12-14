// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
import { TECHNICAL_SCENARIO_DISCLAIMER } from './scenarioDisclaimer.js';
/**
 * Discord incoming-webhook helpers (multipart file + embeds).
 */
import { formatTargetsWithPercent } from './tradePriceUtils.js';

export type DiscordEmbed = {
  title?: string;
  description?: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  footer?: { text: string };
  timestamp?: string;
};

export async function postDiscordWebhook(options: {
  webhookUrl: string;
  content?: string;
  embeds?: DiscordEmbed[];
  filename?: string;
  fileBuffer?: Buffer;
  fileContentType?: string;
}): Promise<{ ok: boolean; status: number; body: string }> {
  const { webhookUrl, content, embeds, filename, fileBuffer, fileContentType } = options;

  if (fileBuffer && filename) {
    const form = new FormData();
    const payload = {
      content: content || undefined,
      embeds: embeds || undefined,
      allowed_mentions: { parse: [] as string[] },
    };
    form.append('payload_json', JSON.stringify(payload));
    const copy = new Uint8Array(fileBuffer.byteLength);
    copy.set(fileBuffer);
    const blob = new Blob([copy.buffer as ArrayBuffer], { type: fileContentType || 'image/png' });
    form.append('files[0]', blob, filename);

    const res = await fetch(webhookUrl, { method: 'POST', body: form });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  }

  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: content || undefined,
      embeds: embeds || undefined,
      allowed_mentions: { parse: [] },
    }),
  });
  const body = await res.text();
  return { ok: res.ok, status: res.status, body };
}

export type DiscordTrade = {
  direction?: string;
  grade?: string;
  entry?: string | number;
  stopLoss?: string | number;
  targets?: Array<string | number>;
  riskRewardRatio?: number;
  reasoning?: string;
  triggerZone?: string;
  setupStatus?: string;
  tradeable?: boolean;
  entryConfirmType?: string;
  entryConfirmLevel?: string | number;
  entryConfirmRationale?: string;
  stopLiftTrigger?: string | number;
  stopLiftTo?: string | number;
  stopLiftRationale?: string;
};

export function tradeEmbeds(
  symbol: string,
  trades: DiscordTrade[],
  options?: { banner?: string; minRiskReward?: number },
): DiscordEmbed[] {
  const minRr = options?.minRiskReward ?? 1.5;
  return trades.slice(0, 2).map((t, i) => {
    const dir = (t.direction || 'SETUP').toUpperCase();
    const notATrade = t.tradeable === false;
    const color = notATrade ? 0x64748b : dir === 'LONG' ? 0x22c55e : dir === 'SHORT' ? 0xef4444 : 0xa855f7;
    const tps = formatTargetsWithPercent(t.entry, t.targets, t.direction, '\n') || '—';
    const rr = t.riskRewardRatio == null ? '—' : `${Number(t.riskRewardRatio).toFixed(2)}R`;
    const confType = String(t.entryConfirmType || 'reclaim').toLowerCase();
    const confLvl = t.entryConfirmLevel ?? t.entry ?? '—';
    const confirm =
      confType === 'touch'
        ? 'Touch entry (open on tag)'
        : `Reclaim ${confLvl} after zone tag` +
          (t.entryConfirmRationale ? `\n${String(t.entryConfirmRationale).slice(0, 180)}` : '');
    const lift =
      t.stopLiftTrigger != null && t.stopLiftTo != null
        ? `Tag ${t.stopLiftTrigger} → move SL to ${t.stopLiftTo}` +
          (t.stopLiftRationale ? `\n${String(t.stopLiftRationale).slice(0, 200)}` : '')
        : '—';
    const gateValue = notATrade
      ? `Not a trade. Measured ${rr} is below the ${minRr}R gate. Shown for review only.`
      : `Clears the ${minRr}R gate (${rr}).`;
    return {
      title: notATrade
        ? `${symbol} · Not a trade · ${dir} · ${rr} below ${minRr}R gate`
        : `${symbol} · Setup ${i + 1} · ${dir}${t.grade ? ` (${t.grade})` : ''}${t.setupStatus === 'active' ? ' · Active now' : t.setupStatus === 'pending' ? ' · Planned - waiting for price' : ''}`,
      color,
      description: [options?.banner, t.reasoning || t.triggerZone].filter(Boolean).join('\n\n') || undefined,
      fields: [
        { name: 'Gate', value: gateValue, inline: false },
        { name: 'Entry', value: String(t.entry ?? '—'), inline: true },
        { name: 'Stop', value: String(t.stopLoss ?? '—'), inline: true },
        { name: 'R:R (to TP1)', value: rr, inline: true },
        { name: 'Entry confirm', value: confirm.slice(0, 400), inline: false },
        { name: 'Targets (% from entry)', value: tps, inline: false },
        { name: 'Stop lift (before TP1)', value: lift.slice(0, 500), inline: false },
      ],
      footer: { text: TECHNICAL_SCENARIO_DISCLAIMER },
      timestamp: new Date().toISOString(),
    };
  });
}

/** Discord incoming-webhook limits used to split a desk post. */
export const DISCORD_LIMITS = {
  content: 2000,
  embedChars: 6000,
  embedsPerMessage: 10,
  title: 256,
  description: 4096,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  fields: 25,
} as const;

export type DiscordMessageChunk = {
  label: string;
  content?: string;
  embeds: DiscordEmbed[];
};

function clipText(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 1) return value.slice(0, max);
  return `${value.slice(0, max - 1)}…`;
}

export function embedTextLength(embed: DiscordEmbed): number {
  let total = (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text?.length ?? 0);
  for (const field of embed.fields ?? []) {
    total += (field.name?.length ?? 0) + (field.value?.length ?? 0);
  }
  return total;
}

export function splitText(value: string, max: number): string[] {
  if (!value) return [];
  if (max < 1) return [value.slice(0, 1)];
  if (value.length <= max) return [value];
  const parts: string[] = [];
  let rest = value;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < Math.floor(max * 0.5)) cut = rest.lastIndexOf(' ', max);
    if (cut < Math.floor(max * 0.5)) cut = max;
    const piece = rest.slice(0, cut).trimEnd();
    if (piece) parts.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

function normalizeEmbed(embed: DiscordEmbed): DiscordEmbed {
  const fields = (embed.fields ?? []).slice(0, DISCORD_LIMITS.fields).map((field) => ({
    name: clipText(field.name?.trim() || '—', DISCORD_LIMITS.fieldName),
    value: clipText(field.value?.trim() || '—', DISCORD_LIMITS.fieldValue),
    inline: field.inline,
  }));
  return {
    title: embed.title ? clipText(embed.title, DISCORD_LIMITS.title) : undefined,
    description: embed.description ? clipText(embed.description, DISCORD_LIMITS.description) : undefined,
    color: embed.color,
    fields: fields.length ? fields : undefined,
    footer: embed.footer?.text
      ? { text: clipText(embed.footer.text, DISCORD_LIMITS.footer) }
      : undefined,
    timestamp: embed.timestamp,
  };
}

function packEmbed(embed: DiscordEmbed): DiscordEmbed[] {
  const norm = normalizeEmbed(embed);
  const title = norm.title;
  const footerText = norm.footer?.text ?? '';
  const fields = norm.fields ?? [];
  const contTitle = title ? clipText(`${title} (2)`, DISCORD_LIMITS.title) : '';
  const chrome = Math.max(title?.length ?? 0, contTitle.length) + footerText.length;
  const descBudget = Math.max(1, Math.min(DISCORD_LIMITS.description, DISCORD_LIMITS.embedChars - chrome));
  const descParts = splitText(norm.description ?? '', descBudget);
  if (!descParts.length) descParts.push('');

  const out: DiscordEmbed[] = [];
  let fieldIndex = 0;
  for (let i = 0; i < descParts.length || fieldIndex < fields.length; i++) {
    const continued = i > 0;
    const thisTitle = title
      ? (continued ? clipText(`${title} (${i + 1})`, DISCORD_LIMITS.title) : title)
      : undefined;
    const description = descParts[i] ?? '';
    let used = (thisTitle?.length ?? 0) + description.length + footerText.length;
    const packed: NonNullable<DiscordEmbed['fields']> = [];
    while (fieldIndex < fields.length && packed.length < DISCORD_LIMITS.fields) {
      const field = fields[fieldIndex];
      const add = field.name.length + field.value.length;
      if (used + add > DISCORD_LIMITS.embedChars) break;
      packed.push(field);
      used += add;
      fieldIndex++;
    }
    if (!thisTitle && !description && !packed.length) break;
    out.push({
      title: thisTitle,
      description: description || undefined,
      color: norm.color,
      fields: packed.length ? packed : undefined,
      footer: footerText ? { text: footerText } : undefined,
      timestamp: continued ? undefined : norm.timestamp,
    });
    if (out.length > 40) break;
  }
  return out.filter((item) => item.title || item.description || item.fields?.length);
}

/** Split content + embeds into webhook calls that each stay inside Discord limits. */
export function chunkDiscordMessages(
  content: string | undefined,
  embeds: DiscordEmbed[] | undefined,
): DiscordMessageChunk[] {
  const flat: DiscordEmbed[] = [];
  for (const embed of embeds ?? []) flat.push(...packEmbed(embed));

  const messages: DiscordMessageChunk[] = [];
  let current: DiscordEmbed[] = [];
  let used = 0;
  const flush = () => {
    if (!current.length) return;
    const label = current.map((embed) => embed.title).filter(Boolean).join(' + ') || `message ${messages.length + 1}`;
    messages.push({ label: label.slice(0, 180), embeds: current });
    current = [];
    used = 0;
  };
  for (const embed of flat) {
    const size = embedTextLength(embed);
    if (current.length >= DISCORD_LIMITS.embedsPerMessage || (current.length > 0 && used + size > DISCORD_LIMITS.embedChars)) {
      flush();
    }
    current.push(embed);
    used += size;
  }
  flush();

  const contentParts = splitText(content ?? '', DISCORD_LIMITS.content);
  if (!messages.length) {
    return contentParts.map((part, index) => ({
      label: index === 0 ? 'content' : `content ${index + 1}`,
      content: part,
      embeds: [],
    }));
  }

  const out: DiscordMessageChunk[] = [{ ...messages[0], content: contentParts[0] }];
  for (let i = 1; i < contentParts.length; i++) {
    out.push({ label: `content ${i + 1}`, content: contentParts[i], embeds: [] });
  }
  for (let i = 1; i < messages.length; i++) out.push(messages[i]);
  return out;
}

export async function postDiscordWebhookChunks(options: {
  webhookUrl: string;
  content?: string;
  embeds?: DiscordEmbed[];
  post?: typeof postDiscordWebhook;
  delayMs?: number;
}): Promise<{
  ok: boolean;
  anyOk: boolean;
  chunks: Array<{ label: string; ok: boolean; status: number; error?: string }>;
}> {
  const post = options.post ?? postDiscordWebhook;
  const delayMs = options.delayMs ?? 350;
  const planned = chunkDiscordMessages(options.content, options.embeds);
  if (!planned.length) return { ok: true, anyOk: true, chunks: [] };

  const chunks: Array<{ label: string; ok: boolean; status: number; error?: string }> = [];
  for (let i = 0; i < planned.length; i++) {
    const part = planned[i];
    const where = `${i + 1}/${planned.length} (${part.label})`;
    if (i > 0 && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const res = await post({
        webhookUrl: options.webhookUrl,
        content: part.content,
        embeds: part.embeds.length ? part.embeds : undefined,
      });
      if (!res.ok) {
        const error = res.body.slice(0, 300);
        console.error(`Discord chunk ${where} failed: HTTP ${res.status} ${error}`);
        chunks.push({ label: part.label, ok: false, status: res.status, error });
      } else {
        chunks.push({ label: part.label, ok: true, status: res.status });
      }
    } catch (err: any) {
      const message = err?.message || 'fetch failed';
      console.error(`Discord chunk ${where} failed: ${message}`);
      chunks.push({ label: part.label, ok: false, status: 0, error: message });
    }
  }
  return {
    ok: chunks.every((chunk) => chunk.ok),
    anyOk: chunks.some((chunk) => chunk.ok),
    chunks,
  };
}
