// Meal estimation: photo and/or text in, structured nutrition estimate out.
// Runs in the browser with the user's own API key (stored only on their device).

export const PROVIDERS = {
  claude: {
    label: 'Claude (Anthropic)',
    keyHint: 'sk-ant-...',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (best, about 2 cents a photo)' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (faster, about 1 cent)' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest, a fraction of a cent)' },
    ],
  },
  openai: {
    label: 'OpenAI',
    keyHint: 'sk-...',
    keyUrl: 'https://platform.openai.com/api-keys',
    models: [
      { id: 'gpt-5.5', label: 'GPT-5.5' },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini (cheaper)' },
    ],
  },
};

export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_food', 'title', 'items', 'assumptions', 'confidence'],
  properties: {
    is_food: { type: 'boolean', description: 'False when the photo is not a meal, snack or drink someone is about to eat or drink.' },
    title: { type: 'string', description: '2 to 5 word name for the meal, e.g. "Chicken burrito bowl".' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'portion', 'grams', 'kcal', 'protein_g', 'carbs_g', 'fat_g'],
        properties: {
          name: { type: 'string' },
          portion: { type: 'string', description: 'Household measure, e.g. "1 cup", "2 slices", "1 tbsp oil".' },
          grams: { type: 'number' },
          kcal: { type: 'number' },
          protein_g: { type: 'number' },
          carbs_g: { type: 'number' },
          fat_g: { type: 'number' },
        },
      },
    },
    assumptions: { type: 'string', description: 'One or two short sentences naming the biggest uncertainties, so the user can correct them.' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
};

export const SYSTEM_PROMPT = `You estimate the nutrition of a meal for a personal calorie and protein log. You get a photo, a short note, or both.

How to estimate:
- List each distinct food or drink as its own item. Fold trivial garnishes into the item they sit on.
- Estimate portions in grams from visual cues: a dinner plate is about 27 cm across, a side plate about 20 cm, a fork about 19 cm, a can is 355 ml. Use hands, packaging and utensils for scale.
- Count what is usually invisible: cooking oil, butter, dressings, sauces, mayo, cheese, sugar and milk in drinks. Give added fats their own item when they are a meaningful share of the calories (for example "1 tbsp olive oil").
- Photo-based calorie estimates run low on average, mostly from missed fats and undersized portions. When you are torn between two portion sizes, pick the larger one.
- Restaurant and takeout food usually carries more oil, salt and bigger portions than home cooking.
- The note overrides the photo. If it names a brand, an amount, a recipe, or says "ate half", follow it.
- If a nutrition label or a recognisable packaged product is visible, use its numbers.
- Keep each item internally consistent: kcal should land near 4 x protein + 4 x carbs + 9 x fat (+ 7 per gram of alcohol).
- If the photo shows something that is not food or drink about to be consumed (a receipt, a screenshot, a person, a pet, a landscape, an empty plate), set is_food to false and return an empty items list.
- Round grams and kcal to whole numbers and macros to one decimal place.
- assumptions: one or two short sentences, plain language, naming what would change the number most (for example "Assumed about 1 tbsp of oil in the stir fry and a 1.5 cup rice portion.").`;

export function buildUserText(note) {
  const n = (note || '').trim();
  return n ? `Note from me: ${n}` : 'No note. Estimate from the photo.';
}

function round1(x) { return Math.round((Number(x) || 0) * 10) / 10; }

// Clamp and clean whatever the model returns so the UI never sees NaN or negative numbers.
export function normalizeEstimate(raw) {
  const r = raw || {};
  const items = Array.isArray(r.items) ? r.items : [];
  const clean = items.map((it) => ({
    name: String(it.name || 'Item').slice(0, 80),
    portion: String(it.portion || '').slice(0, 60),
    grams: Math.max(0, Math.round(Number(it.grams) || 0)),
    kcal: Math.max(0, Math.round(Number(it.kcal) || 0)),
    protein_g: Math.max(0, round1(it.protein_g)),
    carbs_g: Math.max(0, round1(it.carbs_g)),
    fat_g: Math.max(0, round1(it.fat_g)),
  }));
  return {
    is_food: r.is_food !== false && clean.length > 0,
    title: String(r.title || (clean[0] && clean[0].name) || 'Meal').slice(0, 60),
    items: clean,
    assumptions: String(r.assumptions || '').slice(0, 400),
    confidence: ['high', 'medium', 'low'].includes(r.confidence) ? r.confidence : 'medium',
  };
}

export function totals(items, multiplier = 1) {
  const t = { kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  for (const it of items || []) {
    t.kcal += (Number(it.kcal) || 0) * multiplier;
    t.protein_g += (Number(it.protein_g) || 0) * multiplier;
    t.carbs_g += (Number(it.carbs_g) || 0) * multiplier;
    t.fat_g += (Number(it.fat_g) || 0) * multiplier;
  }
  return { kcal: Math.round(t.kcal), protein_g: round1(t.protein_g), carbs_g: round1(t.carbs_g), fat_g: round1(t.fat_g) };
}

export class EstimateError extends Error {}

// image: { mediaType: 'image/jpeg', base64: '...' } or null
export async function estimateMeal({ provider, apiKey, model, image, note, fetchImpl }) {
  if (!apiKey) throw new EstimateError('Add an API key in Settings first.');
  if (!image && !(note || '').trim()) throw new EstimateError('Add a photo or describe what you ate.');
  const raw = provider === 'openai'
    ? await estimateOpenAI({ apiKey, model, image, note, fetchImpl: fetchImpl || fetch.bind(globalThis) })
    : await estimateClaude({ apiKey, model, image, note, fetchImpl });
  return normalizeEstimate(raw);
}

let anthropicModule = null;
async function getAnthropic() {
  if (!anthropicModule) anthropicModule = await import('./vendor/anthropic-sdk-1.17.0.js');
  return anthropicModule.default;
}

async function estimateClaude({ apiKey, model, image, note, fetchImpl }) {
  const Anthropic = await getAnthropic();
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2, timeout: 90_000, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  const content = [];
  if (image) content.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } });
  content.push({ type: 'text', text: buildUserText(note) });
  const params = {
    model: model || 'claude-opus-5-5',
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content }],
  };

  let response;
  // Server-side refusal fallbacks exist for Opus 5.5 and Sonnet 5.5 (not Haiku 5.5).
  const fallbackCapable = params.model === 'claude-opus-5-5' || params.model === 'claude-sonnet-5-5';
  try {
    response = fallbackCapable
      ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : await client.messages.create(params);
  } catch (err) {
    if (fallbackCapable && err instanceof Anthropic.BadRequestError) {
      // A key or org without the fallback beta gets a 400; the plain request is still valid.
      response = await client.messages.create(params).catch((e) => { throw claudeError(Anthropic, e); });
    } else {
      throw claudeError(Anthropic, err);
    }
  }

  if (response.stop_reason === 'refusal') throw new EstimateError('The model declined this one. Try a different photo or type it in.');
  if (response.stop_reason === 'max_tokens') throw new EstimateError('The estimate was cut off. Try again.');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return JSON.parse(text); } catch { throw new EstimateError('Could not read the estimate. Try again.'); }
}

function claudeError(Anthropic, err) {
  if (err instanceof Anthropic.AuthenticationError) return new EstimateError('Claude rejected the API key. Check it in Settings.');
  if (err instanceof Anthropic.PermissionDeniedError) return new EstimateError('This API key is not allowed to use that model.');
  if (err instanceof Anthropic.NotFoundError) return new EstimateError('Model not found. Pick another model in Settings.');
  if (err instanceof Anthropic.RateLimitError) return new EstimateError('Rate limited. Wait a minute and retry.');
  if (err instanceof Anthropic.APIConnectionError) return new EstimateError('No connection to Claude. Check your signal and retry.');
  if (err instanceof Anthropic.APIError) return new EstimateError(`Claude error: ${err.message}`);
  return err instanceof Error ? err : new EstimateError(String(err));
}

async function estimateOpenAI({ apiKey, model, image, note, fetchImpl }) {
  const content = [];
  if (image) content.push({ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.base64}`, detail: 'high' } });
  content.push({ type: 'text', text: buildUserText(note) });
  let res;
  try {
    res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: model || 'gpt-5.5',
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content }],
        response_format: { type: 'json_schema', json_schema: { name: 'meal_estimate', strict: true, schema: SCHEMA } },
      }),
    });
  } catch {
    throw new EstimateError('No connection to OpenAI. Check your signal and retry.');
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new EstimateError('OpenAI rejected the API key. Check it in Settings.');
  if (!res.ok) throw new EstimateError(`OpenAI error: ${(body.error && body.error.message) || res.status}`);
  const msg = body.choices && body.choices[0] && body.choices[0].message;
  if (!msg || msg.refusal) throw new EstimateError('The model declined this one. Try a different photo or type it in.');
  try { return JSON.parse(msg.content); } catch { throw new EstimateError('Could not read the estimate. Try again.'); }
}
