// Monthly review of src/data.json: Claude, with web search, checks each jurisdiction for changes
// since its last check and returns the entry updated. Writes src/data.json and update-summary.md
// (the body of the pull request the workflow opens). Needs ANTHROPIC_API_KEY.
//
//   npm run update                     every jurisdiction
//   npm run update -- argentina chile  only these ids (cheap trial)
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { APPROACH, INSTRUMENT, STATUS, type Jurisdiction } from '../src/types.ts';

// ponytail: all projects share a US$10/month budget; Sonnet runs ~US$2–4 here. claude-haiku-5-5
// (~US$1) to save, claude-opus-5-5 (~US$5–10) if the reviews fall short and the budget grows.
const MODEL = 'claude-sonnet-5-5';
// Stop reviewing once a run's estimated cost reaches this; the rest keep their entries for next month.
const BUDGET = 4;
// Sonnet 5.5 list prices ($ per token); web search is $10 per 1,000.
const price = (u: Anthropic.Beta.BetaUsage) =>
  (u.input_tokens * 2) / 1e6 + (u.output_tokens * 10) / 1e6 + ((u.server_tool_use?.web_search_requests ?? 0) * 10) / 1e3;
const DATA = new URL('../src/data.json', import.meta.url);
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Buenos_Aires' });

const YesNo = z.enum(['si', 'propuesto', 'no']);
const Review = z.object({
  changed: z.boolean().describe('true only if something material changed since the last check'),
  changes: z.array(z.string()).describe('One short line per change, in Spanish, with its date. Empty if nothing changed.'),
  entry: z.object({
    status: z.enum(STATUS.map((s) => s.id) as [string, ...string[]]),
    approach: z.enum(Object.keys(APPROACH) as [string, ...string[]]),
    prohibitions: YesNo,
    genai: YesNo,
    authority: z.string().nullable(),
    instruments: z.array(
      z.object({
        name: z.string(),
        type: z.enum(Object.keys(INSTRUMENT) as [string, ...string[]]),
        date: z.string().describe('YYYY-MM'),
        status: z.string(),
        url: z.string(),
      }),
    ),
    summary: z.string(),
    sources: z.array(z.string()),
    uncertain: z.array(z.string()),
  }),
});
type Review = z.infer<typeof Review>;

const SYSTEM = `You keep up to date a comparison of how Latin American countries regulate artificial intelligence, against the EU, the US and China. Each jurisdiction is one JSON entry. You get the current entry and the date it was last checked; search the web for what changed since then and return the entry updated.

Fields:
- status, the most binding instrument on AI in general (not sector rules): ${STATUS.map((s) => `${s.id} = ${s.label} (${s.hint})`).join('; ')}.
- approach, of the main instrument or the most advanced bill: ${Object.entries(APPROACH).map(([k, v]) => `${k} = ${v}`).join('; ')}.
- prohibitions / genai: whether there are banned uses / rules for generative AI. "propuesto" means it is in a bill, not in force.
- instruments: laws, bills, decrees, strategies and guides, each with its month (YYYY-MM), current status and an official URL.

Rules:
- Prefer primary, official sources (official gazettes, congress and government sites); use press only to find them. Every new instrument needs a working URL.
- Only record what a source confirms. If something is reported but unconfirmed, put it in "uncertain" instead.
- If nothing material changed, return the entry exactly as it is, with changed = false. Don't reword text that is still right.
- Write in plain Rioplatense Spanish, without legal jargon and without opinions.`;

const client = new Anthropic();

async function review(j: Jurisdiction): Promise<{ review: Review; usage: Anthropic.Beta.BetaUsage[] }> {
  const { id, name, region, checked, reviewed, ...entry } = j;
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: 'user', content: `${name}, last checked ${checked}. Today is ${today}.\n\n${JSON.stringify(entry, null, 2)}` },
  ];
  const usage: Anthropic.Beta.BetaUsage[] = [];
  // The server-side search loop pauses after 10 steps (pause_turn); sending its turn back resumes it.
  for (let turn = 0; turn < 5; turn++) {
    const res = await client.beta.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 8 }],
      output_config: { effort: 'medium', format: betaZodOutputFormat(Review) },
      messages,
    });
    usage.push(res.usage);
    if (res.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: res.content });
      continue;
    }
    if (res.stop_reason === 'refusal') throw new Error(`refused (${res.stop_details?.category ?? 'no category'})`);
    if (!res.parsed_output) throw new Error(`no parsed output (stop_reason: ${res.stop_reason})`);
    return { review: res.parsed_output, usage };
  }
  throw new Error('still searching after 5 turns');
}

const only = process.argv.slice(2);
const data: Jurisdiction[] = JSON.parse(readFileSync(DATA, 'utf8'));
const changed: string[] = [];
const same: string[] = [];
const failed: string[] = [];
let cost = 0;

for (const [i, j] of data.entries()) {
  if (only.length && !only.includes(j.id)) continue;
  if (cost >= BUDGET) {
    failed.push(`- **${j.name}**: no se revisó, se alcanzó el tope de US$${BUDGET} de esta corrida`);
    continue;
  }
  console.log(`${j.name}…`);
  try {
    const { review: r, usage } = await review(j);
    for (const u of usage) cost += price(u);
    // Unchanged entries keep their text as is (no silent rewording); changed ones go back to
    // unreviewed until Santiago checks them.
    data[i] = r.changed ? { ...j, ...(r.entry as Partial<Jurisdiction>), checked: today, reviewed: false } : { ...j, checked: today };
    if (r.changed) changed.push(`- **${j.name}**\n${r.changes.map((c) => `  - ${c}`).join('\n')}`);
    else same.push(j.name);
  } catch (e) {
    // Keep the old entry and move on: one failure shouldn't lose the rest of the month's review.
    failed.push(`- **${j.name}**: ${e instanceof Error ? e.message : e}`);
  }
}

writeFileSync(DATA, JSON.stringify(data, null, 2) + '\n');
const summary = [
  `Revisión mensual del ${today}, hecha por ${MODEL} con búsqueda web. Revisá los cambios contra sus fuentes antes de hacer merge.`,
  changed.length ? `### Con cambios\n${changed.join('\n')}` : '### Sin cambios en ningún país',
  same.length && `### Sin cambios\n${same.join(', ')}`,
  failed.length && `### No se pudieron revisar\n${failed.join('\n')}`,
  `Costo aproximado: US$${cost.toFixed(2)}.`,
]
  .filter(Boolean)
  .join('\n\n');
writeFileSync('update-summary.md', summary + '\n');
console.log(`\n${summary}`);
if (failed.length && !changed.length && !same.length) process.exit(1);
