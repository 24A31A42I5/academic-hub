// These imports are resolved by the Supabase/Deno runtime, not the Vite TypeScript project.
// @ts-expect-error Deno remote module
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
// @ts-expect-error Deno remote module
import { encode } from "https://deno.land/std@0.168.0/encoding/base64.ts";
// @ts-expect-error Deno remote module
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
import { analyzeHandwriting } from "../_shared/handwriting/analysisService.ts";
import { createLovableGeminiProvider } from "../_shared/handwriting/provider.ts";
import { aggregatePages, comparePage, type EnrollmentSample, type PageResult as V8PageResult } from "../_shared/handwriting/compare.ts";
import { MIN_ENROLLMENT_SAMPLES } from "../_shared/handwriting/config.ts";
import type { ExtractedProfile } from "../_shared/handwriting/schema.ts";
import { canManageAssignedSection } from "../_shared/security/authorization.ts";

declare const Deno: { env: { get(name: string): string | undefined } };

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const LOVABLE_API_KEY = Deno.env.get('LOVABLE_API_KEY');
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

// ==================== CONFIGURATION ====================
const VERIFICATION_THRESHOLDS = {
  VERIFIED: 75,
  MANUAL_REVIEW: 50,
  REUPLOAD: 0
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

interface PageResult {
  page: number;
  similarity: number | null;
  same_writer: boolean;
  is_handwritten: boolean;
  confidence: string;
  coverage?: number | null;
  status?: string;
  quality_status?: string | null;
  extraction_confidence?: number | null;
  per_sample_scores?: Array<{ sample_id: string; similarity: number | null; coverage: number }>;
  category?: string | null;
}

// ==================== STRICT ENUM DEFINITIONS ====================

const VALID_ENUMS: Record<string, string[]> = {
  slant: ['left_lean', 'right_lean', 'upright'],
  stroke_weight: ['thin', 'medium', 'thick'],
  letter_spacing: ['tight', 'normal', 'wide'],
  word_spacing: ['tight', 'normal', 'wide'],
  baseline: ['straight', 'wavy', 'variable'],
  height_ratio: ['short', 'moderate', 'tall'],
  writing_style: ['cursive', 'print', 'mixed'],
  connectivity: ['connected', 'semi_connected', 'disconnected'],
  line_stability: ['straight', 'rising', 'descending', 'erratic'],
  letter_shape: ['rounded', 'angular', 'looped', 'open', 'closed', 'simple', 'mixed'],
};

interface HandwritingProfile {
  slant: string;
  stroke_weight: string;
  letter_spacing: string;
  word_spacing: string;
  baseline: string;
  height_ratio: string;
  writing_style: string;
  connectivity?: string;
  line_stability?: string;
  letter_formations: {
    a: string;
    e: string;
    g: string;
    r: string;
    t: string;
    s: string;
  };
  confidence_level: number;
}

// ==================== NORMALIZATION (backward compat for old profiles) ====================

const SLANT_MAP: Record<string, string> = {
  "left": "left_lean", "left_lean": "left_lean", "left lean": "left_lean", "leftward": "left_lean",
  "right": "right_lean", "right_lean": "right_lean", "right lean": "right_lean", "rightward": "right_lean",
  "vertical": "upright", "upright": "upright", "straight": "upright", "none": "upright",
};

const WEIGHT_MAP: Record<string, string> = {
  "thin": "thin", "light": "thin", "fine": "thin",
  "medium": "medium", "moderate": "medium", "normal": "medium", "average": "medium",
  "thick": "thick", "heavy": "thick", "bold": "thick",
};

const SPACING_MAP: Record<string, string> = {
  "tight": "tight", "cramped": "tight", "narrow": "tight", "close": "tight", "compressed": "tight",
  "normal": "normal", "moderate": "normal", "average": "normal", "regular": "normal",
  "wide": "wide", "broad": "wide", "spacious": "wide", "loose": "wide", "open": "wide",
};

const BASELINE_MAP: Record<string, string> = {
  "straight": "straight", "stable": "straight", "consistent": "straight", "even": "straight", "level": "straight",
  "wavy": "wavy", "undulating": "wavy", "irregular": "wavy",
  "variable": "variable", "ascending": "variable", "descending": "variable", "varied": "variable", "inconsistent": "variable", "drifting": "variable",
};

const HEIGHT_MAP: Record<string, string> = {
  "short": "short", "small": "short", "compact": "short", "low": "short",
  "moderate": "moderate", "medium": "moderate", "average": "moderate", "normal": "moderate",
  "tall": "tall", "large": "tall", "extended": "tall",
  "approximately twice": "tall", "twice the height": "tall", "2x": "tall", "2:1": "tall",
  "1.5": "moderate", "proportional": "moderate", "1.5:1": "moderate",
};

const STYLE_MAP: Record<string, string> = {
  "cursive": "cursive", "connected": "cursive", "script": "cursive", "flowing": "cursive",
  "print": "print", "block": "print", "disconnected": "print", "manuscript": "print",
  "mixed": "mixed", "hybrid": "mixed", "semi-cursive": "mixed", "partial": "mixed",
};

const CONNECTIVITY_MAP: Record<string, string> = {
  "connected": "connected", "flowing": "connected", "joined": "connected",
  "semi_connected": "semi_connected", "semi-connected": "semi_connected", "partial": "semi_connected",
  "disconnected": "disconnected", "separate": "disconnected", "isolated": "disconnected",
};

const LINE_STABILITY_MAP: Record<string, string> = {
  "straight": "straight", "stable": "straight", "level": "straight",
  "rising": "rising", "ascending": "rising", "upward": "rising",
  "descending": "descending", "falling": "descending", "downward": "descending",
  "erratic": "erratic", "inconsistent": "erratic", "varied": "erratic",
};

const LETTER_SHAPE_MAP: Record<string, string> = {
  "rounded": "rounded", "round": "rounded", "oval": "rounded", "circular": "rounded", "curved": "rounded",
  "angular": "angular", "sharp": "angular", "pointed": "angular",
  "looped": "looped", "loop": "looped", "loopy": "looped",
  "open": "open", "unclosed": "open", "gap": "open",
  "closed": "closed", "sealed": "closed", "complete": "closed",
  "simple": "simple", "basic": "simple", "plain": "simple", "minimal": "simple",
  "mixed": "mixed", "hybrid": "mixed", "varied": "mixed",
};

function normalizeLetterShape(description: string | undefined | null): string {
  if (!description || description === "unknown") return "simple";
  const lower = description.toLowerCase();
  if (VALID_ENUMS.letter_shape.includes(lower)) return lower;
  for (const [keyword, shape] of Object.entries(LETTER_SHAPE_MAP)) {
    if (lower.includes(keyword)) return shape;
  }
  return "simple";
}

function mapEnum(value: string | undefined | null, map: Record<string, string>): string | null {
  if (!value) return null;
  const key = String(value).toLowerCase().trim();
  if (map[key]) return map[key];
  const sortedEntries = Object.entries(map).sort((a, b) => b[0].length - a[0].length);
  for (const [k, v] of sortedEntries) {
    try {
      const regex = new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      if (regex.test(key)) return v;
    } catch { /* ignore */ }
  }
  for (const [k, v] of sortedEntries) {
    if (key.includes(k)) return v;
  }
  return null;
}

function isStrictProfile(raw: any): boolean {
  return VALID_ENUMS.slant.includes(raw.slant) &&
    VALID_ENUMS.stroke_weight.includes(raw.stroke_weight) &&
    VALID_ENUMS.letter_spacing.includes(raw.letter_spacing);
}

function normalizeProfile(raw: any): HandwritingProfile | null {
  if (!raw || typeof raw !== 'object') return null;

  try {
    if (isStrictProfile(raw)) {
      const letter_formations = raw.letter_formations || {};
      return {
        slant: raw.slant,
        stroke_weight: raw.stroke_weight,
        letter_spacing: raw.letter_spacing,
        word_spacing: VALID_ENUMS.word_spacing.includes(raw.word_spacing) ? raw.word_spacing : 'normal',
        baseline: VALID_ENUMS.baseline.includes(raw.baseline) ? raw.baseline : 'straight',
        height_ratio: VALID_ENUMS.height_ratio.includes(raw.height_ratio) ? raw.height_ratio : 'moderate',
        writing_style: VALID_ENUMS.writing_style.includes(raw.writing_style) ? raw.writing_style : 'mixed',
        connectivity: VALID_ENUMS.connectivity?.includes(raw.connectivity) ? raw.connectivity : 'semi_connected',
        line_stability: VALID_ENUMS.line_stability?.includes(raw.line_stability) ? raw.line_stability : 'straight',
        letter_formations: {
          a: VALID_ENUMS.letter_shape.includes(letter_formations.a) ? letter_formations.a : normalizeLetterShape(letter_formations.a),
          e: VALID_ENUMS.letter_shape.includes(letter_formations.e) ? letter_formations.e : normalizeLetterShape(letter_formations.e),
          g: VALID_ENUMS.letter_shape.includes(letter_formations.g) ? letter_formations.g : normalizeLetterShape(letter_formations.g),
          r: VALID_ENUMS.letter_shape.includes(letter_formations.r) ? letter_formations.r : normalizeLetterShape(letter_formations.r),
          t: VALID_ENUMS.letter_shape.includes(letter_formations.t) ? letter_formations.t : normalizeLetterShape(letter_formations.t),
          s: VALID_ENUMS.letter_shape.includes(letter_formations.s) ? letter_formations.s : normalizeLetterShape(letter_formations.s),
        },
        confidence_level: typeof raw.confidence_level === 'number' ? Math.max(0, Math.min(1, raw.confidence_level)) : 0.5,
      };
    }

    // Legacy normalization for old profiles (v3.0/v5.0/v6.0)
    const rawSlant = raw.slant_and_baseline?.slant_direction ?? raw.slant_direction ?? raw.slant;
    const rawStroke = raw.stroke_characteristics?.stroke_width ?? raw.stroke_width ?? raw.stroke_weight;
    const rawLetterSpacing = raw.spacing?.letter_spacing ?? raw.letter_spacing;
    const rawWordSpacing = raw.spacing?.word_spacing ?? raw.word_spacing;
    const rawBaseline = raw.slant_and_baseline?.baseline_behavior ?? raw.baseline_behavior ?? raw.baseline;
    const rawHeightRatio = raw.slant_and_baseline?.height_ratio_upper_lower ?? raw.height_ratio_upper_lower ?? raw.height_ratio;
    const rawStyle = raw.stroke_characteristics?.connections ?? raw.connections ?? raw.writing_style;
    const rawConfidence = raw.confidence_level ?? raw.confidence ?? 0.5;

    const slant = mapEnum(rawSlant, SLANT_MAP);
    const stroke_weight = mapEnum(rawStroke, WEIGHT_MAP);
    const letter_spacing = mapEnum(rawLetterSpacing, SPACING_MAP);
    const word_spacing = mapEnum(rawWordSpacing, SPACING_MAP);
    const baseline = mapEnum(rawBaseline, BASELINE_MAP);
    const height_ratio = mapEnum(rawHeightRatio, HEIGHT_MAP);
    const writing_style = mapEnum(rawStyle, STYLE_MAP);

    if (!slant || !stroke_weight || !letter_spacing || !word_spacing || !baseline || !height_ratio || !writing_style) {
      console.log('normalizeProfile: missing required enum field', {
        slant, stroke_weight, letter_spacing, word_spacing, baseline, height_ratio, writing_style
      });
      return null;
    }

    const rawLetters = raw.letter_formation?.distinctive_letters ?? raw.distinctive_letters ?? raw.letter_formations ?? {};
    const letter_formations = {
      a: normalizeLetterShape(rawLetters.a ?? rawLetters.A),
      e: normalizeLetterShape(rawLetters.e ?? rawLetters.E),
      g: normalizeLetterShape(rawLetters.g ?? rawLetters.G),
      r: normalizeLetterShape(rawLetters.r ?? rawLetters.R),
      t: normalizeLetterShape(rawLetters.t ?? rawLetters.T),
      s: normalizeLetterShape(rawLetters.s ?? rawLetters.S),
    };

    // Try to normalize connectivity and line_stability from old profiles
    const connectivity = mapEnum(raw.connectivity, CONNECTIVITY_MAP) ?? 'semi_connected';
    const line_stability = mapEnum(raw.line_stability, LINE_STABILITY_MAP) ?? 'straight';

    const confidence_level = typeof rawConfidence === 'number' ? Math.max(0, Math.min(1, rawConfidence)) : 0.5;

    return { slant, stroke_weight, letter_spacing, word_spacing, baseline, height_ratio, writing_style, connectivity, line_stability, letter_formations, confidence_level };
  } catch (err) {
    console.error('normalizeProfile error:', err);
    return null;
  }
}

// ==================== STRICT EXTRACTION PROMPT ====================

const EXTRACTION_PROMPT = `You are a forensic handwriting analyst extracting biometric features from a handwriting sample. You MUST return a structured JSON object with EXACT enum values for each feature.

CRITICAL RULES:
1. Use ONLY the exact string values specified below
2. Do NOT use synonyms, descriptions, or variations
3. Return valid JSON without markdown code fences
4. Do NOT include preamble or explanation text

FEATURE EXTRACTION INSTRUCTIONS:

**1. SLANT** — Measure vertical stroke angle relative to baseline
- If strokes lean noticeably left (angle < 85°): return EXACTLY "left_lean"
- If strokes lean noticeably right (angle > 95°): return EXACTLY "right_lean"
- If strokes are vertical or nearly vertical (85-95°): return EXACTLY "upright"

**2. STROKE_WEIGHT** — Observe line thickness
- If lines are noticeably thinner than standard ballpoint pen: return EXACTLY "thin"
- If lines are noticeably thicker than standard ballpoint pen: return EXACTLY "thick"
- If lines are standard thickness: return EXACTLY "medium"

**3. LETTER_SPACING** — Measure horizontal space between letters within words
- If letters touch or nearly touch (< 2mm gap): return EXACTLY "tight"
- If letters have large gaps (> 5mm): return EXACTLY "wide"
- If spacing is standard (2-5mm): return EXACTLY "normal"

**4. WORD_SPACING** — Measure horizontal space between words
- If word gaps are narrow (< 8mm): return EXACTLY "tight"
- If word gaps are large (> 15mm): return EXACTLY "wide"
- If spacing is standard (8-15mm): return EXACTLY "normal"

**5. BASELINE** — Observe whether writing sits on a straight horizontal line
- If writing follows a straight horizontal line: return EXACTLY "straight"
- If writing curves or waves consistently: return EXACTLY "wavy"
- If baseline is inconsistent or erratic: return EXACTLY "variable"

**6. HEIGHT_RATIO** — Compare the height of uppercase to lowercase letters
- If uppercase is 2x or taller than lowercase: return EXACTLY "tall"
- If uppercase is 1.3-1.7x the height of lowercase: return EXACTLY "moderate"
- If uppercase is barely taller than lowercase: return EXACTLY "short"

**7. WRITING_STYLE** — Identify the connection pattern between letters
- If most letters connect in flowing cursive: return EXACTLY "cursive"
- If letters are clearly separated (print): return EXACTLY "print"
- If partially connected: return EXACTLY "mixed"

**8. CONNECTIVITY** — Measure how strokes connect between letters
- If strokes flow continuously between most letters: return EXACTLY "connected"
- If some letters connect, some don't: return EXACTLY "semi_connected"
- If letters are clearly isolated: return EXACTLY "disconnected"

**9. LINE_STABILITY** — Observe the trend of baseline across the page
- If baseline maintains straight horizontal: return EXACTLY "straight"
- If baseline trends upward across the page: return EXACTLY "rising"
- If baseline trends downward: return EXACTLY "descending"
- If baseline varies inconsistently: return EXACTLY "erratic"

**10. LETTER_FORMATIONS** — For each letter (a, e, g, r, t, s), classify shape:
- Smooth curves dominant: return EXACTLY "rounded"
- Sharp angles dominant: return EXACTLY "angular"
- Has decorative loops: return EXACTLY "looped"
- Open tops/sides: return EXACTLY "open"
- Fully enclosed: return EXACTLY "closed"
- Plain/simple form: return EXACTLY "simple"
- Mixed characteristics: return EXACTLY "mixed"

**11. IS_HANDWRITTEN** — true if handwritten, false if typed/printed

**12. CONFIDENCE_LEVEL** — 0.0 to 1.0 based on image quality

REQUIRED JSON OUTPUT FORMAT (no markdown, no explanation):

{
  "slant": "right_lean",
  "stroke_weight": "medium",
  "letter_spacing": "normal",
  "word_spacing": "normal",
  "baseline": "straight",
  "height_ratio": "moderate",
  "writing_style": "print",
  "connectivity": "semi_connected",
  "line_stability": "straight",
  "letter_formations": {
    "a": "rounded",
    "e": "open",
    "g": "looped",
    "r": "angular",
    "t": "simple",
    "s": "closed"
  },
  "is_handwritten": true,
  "confidence_level": 0.9
}`;

// ==================== FEATURE EXTRACTION (Stage 1) ====================

const EXTRACTION_ATTEMPTS = 3;

function pickMostFrequent<T extends string>(values: T[], fallback: T): T {
  if (values.length === 0) return fallback;
  const counts = new Map<T, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let bestValue = fallback;
  let bestCount = -1;
  for (const [value, count] of counts.entries()) {
    if (count > bestCount) {
      bestValue = value;
      bestCount = count;
    }
  }
  return bestValue;
}

function buildConsensusProfile(profiles: HandwritingProfile[]): HandwritingProfile {
  const base = profiles[0];
  return {
    slant: pickMostFrequent(profiles.map((p) => p.slant), base.slant),
    stroke_weight: pickMostFrequent(profiles.map((p) => p.stroke_weight), base.stroke_weight),
    letter_spacing: pickMostFrequent(profiles.map((p) => p.letter_spacing), base.letter_spacing),
    word_spacing: pickMostFrequent(profiles.map((p) => p.word_spacing), base.word_spacing),
    baseline: pickMostFrequent(profiles.map((p) => p.baseline), base.baseline),
    height_ratio: pickMostFrequent(profiles.map((p) => p.height_ratio), base.height_ratio),
    writing_style: pickMostFrequent(profiles.map((p) => p.writing_style), base.writing_style),
    connectivity: pickMostFrequent(profiles.map((p) => p.connectivity ?? 'semi_connected'), base.connectivity ?? 'semi_connected'),
    line_stability: pickMostFrequent(profiles.map((p) => p.line_stability ?? 'straight'), base.line_stability ?? 'straight'),
    letter_formations: {
      a: pickMostFrequent(profiles.map((p) => p.letter_formations.a), base.letter_formations.a),
      e: pickMostFrequent(profiles.map((p) => p.letter_formations.e), base.letter_formations.e),
      g: pickMostFrequent(profiles.map((p) => p.letter_formations.g), base.letter_formations.g),
      r: pickMostFrequent(profiles.map((p) => p.letter_formations.r), base.letter_formations.r),
      t: pickMostFrequent(profiles.map((p) => p.letter_formations.t), base.letter_formations.t),
      s: pickMostFrequent(profiles.map((p) => p.letter_formations.s), base.letter_formations.s),
    },
    confidence_level: Math.max(0, Math.min(1, profiles.reduce((sum, p) => sum + (p.confidence_level || 0.8), 0) / profiles.length)),
  };
}

async function extractPageFeaturesOnce(
  pageNumber: number,
  imageBase64: string,
  apiKey: string
): Promise<{ profile: HandwritingProfile | null; is_handwritten: boolean }> {
  const aiResponse = await fetch('https://ai.gateway.lovable.dev/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'google/gemini-2.5-flash',
      temperature: 0,
      top_p: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: EXTRACTION_PROMPT },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${imageBase64}` }
            }
          ]
        }
      ],
    }),
  });

  if (!aiResponse.ok) {
    const status = aiResponse.status;
    if (status === 429) throw new Error('Rate limit exceeded');
    if (status === 402) throw new Error('AI credits exhausted');
    throw new Error(`AI Gateway error: ${status}`);
  }

  const aiData = await aiResponse.json();
  const responseText = aiData.choices?.[0]?.message?.content || '';

  const cleanedText = responseText.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return { profile: null, is_handwritten: true };
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    const is_handwritten = parsed.is_handwritten !== false;
    const profile = normalizeProfile(parsed);
    return { profile, is_handwritten };
  } catch {
    return { profile: null, is_handwritten: true };
  }
}

async function extractPageFeatures(
  pageNumber: number,
  imageBase64: string,
  apiKey: string
): Promise<{ profile: HandwritingProfile | null; is_handwritten: boolean }> {
  console.log(`Extracting features for page ${pageNumber} with ${EXTRACTION_ATTEMPTS} parallel attempts...`);

  const successfulProfiles: HandwritingProfile[] = [];
  let nonHandwrittenVotes = 0;

  // Run the consensus attempts concurrently — they are independent and this cuts
  // per-page latency roughly 3x compared to the previous sequential loop.
  const settled = await Promise.allSettled(
    Array.from({ length: EXTRACTION_ATTEMPTS }, () =>
      extractPageFeaturesOnce(pageNumber, imageBase64, apiKey)
    )
  );

  for (const [index, outcome] of settled.entries()) {
    if (outcome.status !== 'fulfilled') {
      console.error(`Page ${pageNumber}: attempt ${index + 1} threw`, outcome.reason);
      continue;
    }
    const result = outcome.value;
    if (!result.is_handwritten) nonHandwrittenVotes++;
    if (result.profile) successfulProfiles.push(result.profile);
    console.log(`Page ${pageNumber}: attempt ${index + 1}/${EXTRACTION_ATTEMPTS} -> ${result.profile ? 'ok' : 'failed'}, handwritten=${result.is_handwritten}`);
  }

  // If every attempt threw (rate limit / gateway outage), surface it to the caller
  // so the submission gets the correct fallback instead of a silent 50%.
  if (settled.every((s) => s.status === 'rejected')) {
    throw (settled[0] as PromiseRejectedResult).reason;
  }


  if (nonHandwrittenVotes >= 2) {
    return { profile: null, is_handwritten: false };
  }

  if (successfulProfiles.length === 0) {
    console.error(`Page ${pageNumber}: all extraction attempts failed`);
    return { profile: null, is_handwritten: true };
  }

  const profile = successfulProfiles.length === 1
    ? successfulProfiles[0]
    : buildConsensusProfile(successfulProfiles);

  console.log(`Page ${pageNumber}: extraction consensus from ${successfulProfiles.length}/${EXTRACTION_ATTEMPTS} attempts`);

  return { profile, is_handwritten: true };
}

// ==================== WEIGHTED COMPARISON (Stage 2) ====================

interface WeightedComparisonResult {
  similarity_score: number;
  same_writer: boolean;
  confidence_level: number;
  key_observations: string[];
  rare_feature_matches: number;
  common_feature_matches: number;
  evidence_strength: string;
  threshold_used: number;
  weighted_breakdown: any;
}

function compareProfilesWeighted(
  ref: HandwritingProfile,
  sub: HandwritingProfile,
  weightMap: Map<string, number>
): WeightedComparisonResult {
  let matchedWeightedScore = 0;
  let maxWeightedScore = 0;
  const matches: string[] = [];
  const differences: string[] = [];
  let rareMatchCount = 0;
  let commonMatchCount = 0;
  const breakdown: any = {};

  const getWeight = (category: string, value: string): number => {
    const key = `${category}:${value}`;
    return weightMap.get(key) ?? 0.5;
  };

  const compareFeature = (
    category: string,
    refValue: string | undefined,
    subValue: string | undefined,
    maxPoints: number,
    featureName: string
  ): void => {
    if (!refValue || !subValue) {
      // Skip features not present in older profiles
      return;
    }
    const weight = getWeight(category, refValue);
    const weightedMaxPoints = maxPoints * weight;
    maxWeightedScore += weightedMaxPoints;

    if (refValue !== subValue) {
      differences.push(`${featureName} differs (${refValue} vs ${subValue})`);
      breakdown[category] = { matched: false, reference: refValue, submission: subValue, points: 0, max_points: maxPoints, weight };
      return;
    }

    matchedWeightedScore += weightedMaxPoints;

    if (weight >= 0.70) {
      rareMatchCount++;
      matches.push(`${featureName}: ${refValue} [RARE +${weightedMaxPoints.toFixed(1)}pts, w=${weight.toFixed(2)}]`);
    } else {
      commonMatchCount++;
      matches.push(`${featureName}: ${refValue} [+${weightedMaxPoints.toFixed(1)}pts, w=${weight.toFixed(2)}]`);
    }
    breakdown[category] = { matched: true, value: refValue, weight, points: weightedMaxPoints, max_points: maxPoints };
  };

  // Compare all main features
  compareFeature('slant', ref.slant, sub.slant, 12, 'Slant');
  compareFeature('stroke_weight', ref.stroke_weight, sub.stroke_weight, 8, 'Stroke weight');
  compareFeature('letter_spacing', ref.letter_spacing, sub.letter_spacing, 10, 'Letter spacing');
  compareFeature('word_spacing', ref.word_spacing, sub.word_spacing, 8, 'Word spacing');
  compareFeature('baseline', ref.baseline, sub.baseline, 8, 'Baseline');
  compareFeature('height_ratio', ref.height_ratio, sub.height_ratio, 8, 'Height ratio');
  compareFeature('writing_style', ref.writing_style, sub.writing_style, 10, 'Writing style');
  compareFeature('connectivity', ref.connectivity, sub.connectivity, 8, 'Connectivity');
  compareFeature('line_stability', ref.line_stability, sub.line_stability, 6, 'Line stability');

  // Letter formations (30 points total, 5 per letter)
  const letters = ['a', 'e', 'g', 'r', 't', 's'] as const;
  const letterBreakdown: any = {};
  for (const letter of letters) {
    const refShape = ref.letter_formations[letter];
    const subShape = sub.letter_formations[letter];

    if (!refShape) continue;
    if (!subShape) {
      const missingWeight = getWeight('letter_shape', refShape);
      maxWeightedScore += 5 * missingWeight;
      differences.push(`Letter ${letter} missing in submission (${refShape})`);
      letterBreakdown[letter] = { matched: false, reference: refShape, submission: subShape, points: 0, max_points: 5 };
      continue;
    }

    const weight = getWeight('letter_shape', refShape);
    const weightedMaxPoints = 5 * weight;
    maxWeightedScore += weightedMaxPoints;

    if (refShape === subShape) {
      matchedWeightedScore += weightedMaxPoints;
      if (weight >= 0.70) {
        rareMatchCount++;
        matches.push(`Letter ${letter}: ${refShape} [RARE +${weightedMaxPoints.toFixed(1)}pts]`);
      } else {
        commonMatchCount++;
        matches.push(`Letter ${letter}: ${refShape} [+${weightedMaxPoints.toFixed(1)}pts]`);
      }
      letterBreakdown[letter] = { matched: true, shape: refShape, weight, points: weightedMaxPoints, max_points: 5 };
    } else {
      differences.push(`Letter ${letter}: ${refShape} vs ${subShape}`);
      letterBreakdown[letter] = { matched: false, reference: refShape, submission: subShape, points: 0, max_points: 5, weight };
    }
  }
  breakdown.letter_formations = letterBreakdown;

  // Normalize to 0-100
  const normalizedScore = maxWeightedScore > 0
    ? (matchedWeightedScore / maxWeightedScore) * 100
    : 0;

  // Confidence adjustment
  const refConfidence = ref.confidence_level || 0.8;
  const subConfidence = sub.confidence_level || 0.8;
  const avgConfidence = (refConfidence + subConfidence) / 2;
  const confidenceAdjusted = normalizedScore * avgConfidence;
  const finalScore = Math.max(0, Math.min(100, Math.round(confidenceAdjusted)));

  // Dynamic threshold based on rare evidence
  let threshold = 70;
  threshold -= rareMatchCount * 3;
  if (avgConfidence < 0.7) threshold += 5;
  // Removed: common-only penalty was causing inconsistent thresholds across pages
  // of the same submission, penalizing pages where AI happened to miss rare features
  threshold = Math.max(60, Math.min(threshold, 80));

  let evidenceStrength = 'weak';
  if (rareMatchCount >= 5) evidenceStrength = 'very_strong';
  else if (rareMatchCount >= 3) evidenceStrength = 'strong';
  else if (rareMatchCount >= 1) evidenceStrength = 'moderate';

  const topMatches = matches.slice(0, 8);
  const topDifferences = differences.slice(0, 4);
  const observations = [
    ...topMatches,
    ...topDifferences,
    `[Score: ${finalScore}/100, Raw: ${normalizedScore.toFixed(1)}, Conf: ${(avgConfidence * 100).toFixed(0)}%, Thresh: ${threshold}, Rare: ${rareMatchCount}, Common: ${commonMatchCount}, Evidence: ${evidenceStrength}]`
  ];

  console.log(`Weighted comparison: final=${finalScore}, threshold=${threshold}, rare=${rareMatchCount}, common=${commonMatchCount}, evidence=${evidenceStrength}`);

  return {
    similarity_score: finalScore,
    same_writer: finalScore >= threshold,
    confidence_level: avgConfidence,
    key_observations: observations,
    rare_feature_matches: rareMatchCount,
    common_feature_matches: commonMatchCount,
    evidence_strength: evidenceStrength,
    threshold_used: threshold,
    weighted_breakdown: breakdown,
  };
}

// ==================== UTILITIES ====================

async function fetchImageAsBase64(url: string, supabase: any): Promise<{ base64: string; size: number }> {
  console.log('Fetching image:', url);
  
  if (!url.startsWith('http')) {
    const { data: signedData, error: signedError } = await supabase.storage
      .from('uploads')
      .createSignedUrl(url.split('?')[0], 300);
    if (signedError) throw new Error(`Failed to access file: ${signedError.message}`);
    url = signedData.signedUrl;
  } else {
    const uploadsBucketMatch = url.match(/\/storage\/v1\/object\/public\/uploads\/(.+?)(\?.*)?$/);
    if (uploadsBucketMatch) {
      const filePath = uploadsBucketMatch[1];
      const { data: signedData, error: signedError } = await supabase.storage
        .from('uploads')
        .createSignedUrl(filePath, 300);
      if (signedError) throw new Error(`Failed to access file: ${signedError.message}`);
      url = signedData.signedUrl;
    } else {
      throw new Error('Invalid submission file URL. Only uploads bucket files are allowed.');
    }
  }
  
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch image: ${response.status}`);
  const arrayBuffer = await response.arrayBuffer();
  const base64 = encode(arrayBuffer);
  return { base64, size: arrayBuffer.byteLength };
}

function determineRiskLevel(score: number | null, hasCriticalFlag: boolean): string {
  if (score === null) return 'medium';
  if (hasCriticalFlag || score < VERIFICATION_THRESHOLDS.MANUAL_REVIEW) return 'high';
  if (score < VERIFICATION_THRESHOLDS.VERIFIED) return 'medium';
  return 'low';
}

function determineStatus(score: number | null, hasCriticalFlag: boolean, hasTypedContent: boolean): string {
  if (score === null) return 'needs_manual_review';
  if (hasTypedContent) return 'needs_manual_review';
  if (hasCriticalFlag || score < VERIFICATION_THRESHOLDS.MANUAL_REVIEW) return 'needs_manual_review';
  if (score < VERIFICATION_THRESHOLDS.VERIFIED) return 'needs_manual_review';
  return 'verified';
}

type ErrorType = 'no_profile' | 'file_too_large' | 'ai_gateway_error' | 'parse_error' | 'rate_limit' | 'typed_content_detected' | 'unknown';

interface FallbackResult {
  score: number | null;
  risk_level: string;
  status: string;
  error_type: ErrorType;
  message: string;
}

function getFallbackResult(errorType: ErrorType): FallbackResult {
  const fallbacks: Record<ErrorType, FallbackResult> = {
    no_profile: { score: null, risk_level: 'medium', status: 'needs_manual_review', error_type: 'no_profile', message: 'Enrollment is incomplete. Add at least 3 handwriting samples before automatic consistency results are available.' },
    file_too_large: { score: null, risk_level: 'medium', status: 'needs_manual_review', error_type: 'file_too_large', message: 'Image too large for automatic verification. Manual review required.' },
    typed_content_detected: { score: null, risk_level: 'medium', status: 'needs_manual_review', error_type: 'typed_content_detected', message: 'Typed or printed content detected. Only handwritten pages are accepted; no consistency score was produced.' },
    rate_limit: { score: null, risk_level: 'medium', status: 'needs_manual_review', error_type: 'rate_limit', message: 'AI service busy. Manual review required; no consistency score was produced.' },
    ai_gateway_error: { score: null, risk_level: 'medium', status: 'needs_manual_review', error_type: 'ai_gateway_error', message: 'AI analysis temporarily unavailable. Manual review required; no consistency score was produced.' },
    parse_error: { score: null, risk_level: 'medium', status: 'needs_manual_review', error_type: 'parse_error', message: 'Could not process AI response. Manual review required; no consistency score was produced.' },
    unknown: { score: null, risk_level: 'medium', status: 'needs_manual_review', error_type: 'unknown', message: 'Verification encountered an issue. Manual review required; no consistency score was produced.' },
  };
  return { ...fallbacks[errorType] };
}

// ==================== MAIN HANDLER ====================

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // ==================== AUTHENTICATION ====================
    const authHeader = req.headers.get('authorization') ?? '';
    const token = authHeader.replace('Bearer ', '').trim();
    if (!token) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    // Validate the caller's JWT. Prefer local verification via getClaims (works
    // with asymmetric signing keys), fall back to a server round-trip.
    let userId: string | null = null;
    try {
      const authClient = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_ANON_KEY') ?? '');
      const { data: claimsData } = await authClient.auth.getClaims(token);
      userId = (claimsData?.claims?.sub as string | undefined) ?? null;
    } catch (_) { /* fall through */ }

    if (!userId) {
      const { data: { user } } = await supabase.auth.getUser(token);
      userId = user?.id ?? null;
    }

    if (!userId) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }


    // Resolve caller profile & role
    const { data: callerProfile } = await supabase
      .from('profiles')
      .select('id')
      .eq('user_id', userId)
      .single();
    if (!callerProfile) {
      return new Response(JSON.stringify({ error: 'Profile not found' }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { data: callerRoles, error: callerRolesError } = await supabase
      .from('user_roles')
      .select('role')
      .eq('user_id', userId);
    if (callerRolesError) throw new Error('Unable to verify account access');
    const roleNames = (callerRoles ?? []).map((row: { role: string }) => row.role);
    const callerRole = roleNames.includes('admin') ? 'admin' : roleNames.includes('faculty') ? 'faculty' : roleNames.includes('student') ? 'student' : null;

    const body = await req.json();
    const { submission_id } = body;

    console.log('=== HANDWRITING VERIFICATION v7.0-MASTERPIECE START ===');
    console.log('Submission ID:', submission_id);
    if (!submission_id) throw new Error('submission_id is required');
    if (!LOVABLE_API_KEY) throw new Error('LOVABLE_API_KEY is not configured');

    // Load feature statistics for weighted comparison
    const { data: featureStats, error: statsError } = await supabase
      .from('feature_statistics')
      .select('feature_category, feature_value, discriminative_weight');

    if (statsError) console.error('Failed to load feature statistics:', statsError);

    const weightMap = new Map<string, number>();
    featureStats?.forEach((stat: any) => {
      const key = `${stat.feature_category}:${stat.feature_value}`;
      weightMap.set(key, stat.discriminative_weight);
    });
    console.log('Loaded', weightMap.size, 'feature weights');

    // Ownership / authorization verification
    const { data: submissionRow } = await supabase
      .from('submissions')
      .select('student_profile_id, assignment_id, file_url, file_urls')
      .eq('id', submission_id)
      .single();

    if (!submissionRow) throw new Error('Submission not found');

    const student_profile_id = submissionRow.student_profile_id;
    const imageUrls: string[] = submissionRow.file_urls?.length ? submissionRow.file_urls : (submissionRow.file_url ? [submissionRow.file_url] : []);
    if (imageUrls.length === 0) throw new Error('No stored submission files found');
    console.log('Image URLs:', imageUrls.length, 'pages');
    console.log('Student Profile ID:', student_profile_id);

    // Authorization: owning student, assignment faculty, or admin
    const isOwner = callerProfile.id === submissionRow.student_profile_id;
    let isFaculty = false;
    if (callerRole === 'faculty') {
      const { data: assignment } = await supabase
        .from('assignments')
        .select('faculty_profile_id, year, branch, section')
        .eq('id', submissionRow.assignment_id)
        .single();
      if (assignment?.faculty_profile_id === callerProfile.id) {
        const { data: sectionMapping } = await supabase
          .from('faculty_sections')
          .select('id')
          .eq('faculty_profile_id', callerProfile.id)
          .eq('year', assignment.year)
          .eq('branch', assignment.branch)
          .eq('section', assignment.section)
          .maybeSingle();
        isFaculty = canManageAssignedSection({
          role: callerRole,
          callerProfileId: callerProfile.id,
          assignmentFacultyProfileId: assignment.faculty_profile_id,
          hasActiveSectionMapping: Boolean(sectionMapping),
        });
      }
    }
    const isAdmin = callerRole === 'admin';

    if (!isOwner && !isFaculty && !isAdmin) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }


    const { data: studentProfile } = await supabase
      .from('profiles')
      .select('user_id')
      .eq('id', student_profile_id)
      .single();

    if (!studentProfile?.user_id) {
      throw new Error('Student profile not found for submission ownership check');
    }

    for (const path of imageUrls) {
      const storagePath = path.startsWith('http')
        ? path.match(/\/storage\/v1\/object\/(?:public|sign)\/uploads\/(.+?)(\?.*)?$/)?.[1]
        : path;

      if (!storagePath) {
        throw new Error('Invalid submission file path format');
      }

      if (!storagePath.startsWith(studentProfile.user_id + '/')) {
        throw new Error(`Access denied: file path does not belong to student`);
      }
    }

    // Fetch the consolidated profile and its accepted samples. The samples are
    // the source of truth for v8 comparison; the consolidated row remains for
    // backward-compatible screens and reporting.
    const { data: studentDetails, error: studentError } = await supabase
      .from('student_details')
      .select('handwriting_feature_embedding, handwriting_url, handwriting_features_extracted_at, roll_number')
      .eq('profile_id', student_profile_id)
      .single();

    if (studentError) throw new Error('Failed to fetch student details');

    const { data: acceptedSamples } = await supabase
      .from('handwriting_samples')
      .select('id, extracted_features')
      .eq('student_profile_id', student_profile_id)
      .eq('status', 'accepted')
      .order('created_at', { ascending: true });

    if (!studentDetails?.handwriting_feature_embedding || (acceptedSamples?.length ?? 0) < MIN_ENROLLMENT_SAMPLES) {
      console.log('No handwriting profile found - marking for manual review');
      const fallback = getFallbackResult('no_profile');
      
      await supabase
        .from('submissions')
        .update({
          ai_similarity_score: fallback.score,
          ai_confidence_score: 0,
          ai_risk_level: fallback.risk_level,
          status: fallback.status,
          verified_at: new Date().toISOString(),
          ai_analysis_details: {
            algorithm_version: '7.0-masterpiece-weighted',
            error_type: fallback.error_type,
            reason: fallback.message,
            page_count: imageUrls.length,
            recommendation: 'Student needs to submit handwriting sample first'
          },
          page_verification_results: null,
        })
        .eq('id', submission_id);

      return new Response(JSON.stringify({ success: true, ...fallback }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const enrollmentSamples = (acceptedSamples ?? [])
      .filter((sample: { id: string; extracted_features: unknown }) => sample.extracted_features)
      .map((sample: { id: string; extracted_features: unknown }) => ({ id: sample.id, profile: sample.extracted_features as ExtractedProfile })) as EnrollmentSample[];
    if (enrollmentSamples.length < MIN_ENROLLMENT_SAMPLES) {
      const fallback = getFallbackResult('parse_error');
      fallback.message = 'Enrollment samples are incomplete. Add three accepted camera samples before verification.';
      await supabase.from('submissions').update({ ai_similarity_score: null, ai_confidence_score: 0, ai_risk_level: fallback.risk_level, status: fallback.status, verified_at: new Date().toISOString(), ai_analysis_details: { algorithm_version: '8.0-consistency', error_type: fallback.error_type, reason: fallback.message, page_count: imageUrls.length }, page_verification_results: null }).eq('id', submission_id);
      return new Response(JSON.stringify({ success: true, ...fallback }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const provider = createLovableGeminiProvider(LOVABLE_API_KEY);
    console.log('Loaded v8 enrollment samples:', enrollmentSamples.length);

    // Process each page
    const pageResults: PageResult[] = [];
    let hasTypedContent = false;
    let hasDifferentWriter = false;
    let totalRareMatches = 0;
    let totalCommonMatches = 0;
    let overallEvidenceStrength = 'weak';
    let lastComparisonResult: WeightedComparisonResult | null = null;

    // Pages are independent — process them concurrently (bounded) so a 5-page
    // submission no longer takes 5x a single-page one.
    const PAGE_CONCURRENCY = 3;

    const processPage = async (
      pageUrl: string,
      pageNum: number
    ): Promise<{ result: PageResult; comparison: WeightedComparisonResult | null }> => {
      console.log(`Processing page ${pageNum}/${imageUrls.length}...`);
      try {
        const { base64: pageBase64, size: pageBytes } = await fetchImageAsBase64(pageUrl, supabase);

        if (pageBytes > MAX_IMAGE_BYTES) {
          return { result: { page: pageNum, similarity: null, same_writer: false, is_handwritten: true, confidence: 'low' }, comparison: null };
        }

        const analysis = await analyzeHandwriting(provider, pageBase64);
        if (!analysis.ok) return { result: { page: pageNum, similarity: null, same_writer: false, is_handwritten: true, confidence: 'low', status: 'processing_error' }, comparison: null };
        const v8Result = comparePage(pageNum, analysis.profile, enrollmentSamples);
        return { result: { ...v8Result, similarity: v8Result.similarity, same_writer: v8Result.category === 'high', is_handwritten: v8Result.is_handwritten, confidence: v8Result.confidence }, comparison: null };
      } catch (pageError: any) {
        console.error(`Error processing page ${pageNum}:`, pageError);
        return { result: { page: pageNum, similarity: null, same_writer: false, is_handwritten: true, confidence: 'low' }, comparison: null };
      }
    };

    const processed: Array<{ result: PageResult; comparison: WeightedComparisonResult | null }> = [];
    for (let start = 0; start < imageUrls.length; start += PAGE_CONCURRENCY) {
      const batch = imageUrls.slice(start, start + PAGE_CONCURRENCY);
      const batchResults = await Promise.all(
        batch.map((url: string, offset: number) => processPage(url, start + offset + 1))
      );
      processed.push(...batchResults);
    }

    for (const { result, comparison } of processed) {
      pageResults.push(result);
      if (!result.is_handwritten) hasTypedContent = true;
      if (result.category === 'low' || result.status === 'processing_error') hasDifferentWriter = true;
      if (comparison) {
        lastComparisonResult = comparison;
        totalRareMatches += comparison.rare_feature_matches;
        totalCommonMatches += comparison.common_feature_matches;
        if (comparison.evidence_strength === 'very_strong' || comparison.evidence_strength === 'strong') {
          overallEvidenceStrength = comparison.evidence_strength;
        }
        if (!comparison.same_writer) hasDifferentWriter = true;
      }
    }


    // Robust multi-page aggregation:
    // Use weighted average (penalizing outliers) instead of pure minimum
    // which is too sensitive to per-page extraction noise
    const assignmentPages = pageResults.map((page) => ({
      ...page,
      status: page.status ?? 'processing_error',
      coverage: page.coverage ?? null,
    })) as unknown as V8PageResult[];
    const assignmentResult = aggregatePages(assignmentPages);
    const overallSimilarity = assignmentResult.similarity;
    const overallCategory = assignmentResult.category;
    const overallSameWriter = overallCategory === 'high';
    
    // Use the best threshold across pages (most evidence = fairest threshold)
    const confidenceLevels = pageResults.map(p => p.confidence);
    const overallConfidence = confidenceLevels.includes('low') ? 'low' 
      : confidenceLevels.includes('medium') ? 'medium' 
      : 'high';
    const confidenceScore = overallConfidence === 'high' ? 90 : overallConfidence === 'medium' ? 70 : 50;

    console.log(`Aggregation: score=${overallSimilarity ?? 'none'}, category=${overallCategory ?? 'none'}, valid=${assignmentResult.valid_pages}`);

    // Determine final status
    const hasCriticalFlag = hasDifferentWriter || hasTypedContent;
    let riskLevel = determineRiskLevel(overallSimilarity, hasCriticalFlag);
    let status = determineStatus(overallSimilarity, hasCriticalFlag, hasTypedContent);

    // Build reasoning
    let finalReasoning = '';
    if (hasTypedContent) finalReasoning = 'One or more pages contain typed/printed content. ';
    if (hasDifferentWriter) finalReasoning += 'Handwriting inconsistency detected. ';
    if (overallSameWriter && !hasTypedContent) {
      finalReasoning = `All ${pageResults.length} valid pages are consistent at ${overallSimilarity}% similarity.`;
    } else if (!hasTypedContent && !hasDifferentWriter) {
      finalReasoning = overallSimilarity === null ? 'No consistency score was produced. Manual review is required.' : `Consistency review completed with ${overallSimilarity}% overall similarity across ${assignmentResult.valid_pages} valid pages.`;
    }

    // ==================== ANTI-SPOOFING CHECK ====================
    let spoofingRiskLevel = 'none';
    try {
      console.log('Checking for spoofing patterns...');
      const submissionProfileSnapshot = lastComparisonResult?.weighted_breakdown || {};
      
      const { data: spoofingRisk, error: spoofingError } = await supabase
        .rpc('check_spoofing_risk', {
          p_student_profile_id: student_profile_id,
          p_current_profile: submissionProfileSnapshot,
          p_similarity_score: overallSimilarity
        });

      if (spoofingError) {
        console.error('Spoofing check failed:', spoofingError);
      } else if (spoofingRisk) {
        spoofingRiskLevel = spoofingRisk;
        console.log(`Spoofing risk level: ${spoofingRiskLevel}`);

        if (spoofingRiskLevel === 'high') {
          console.warn(`⚠️ HIGH SPOOFING RISK for student ${student_profile_id}`);
          status = 'needs_manual_review';
          riskLevel = 'high';
          finalReasoning = 'WARNING: Potential AI-generated submission detected (multiple perfect matches). ' + finalReasoning;
        } else if (spoofingRiskLevel === 'medium') {
          console.log('⚠️ Medium spoofing risk - flagging for review');
        }
      }
    } catch (error) {
      console.error('Error in spoofing detection:', error);
    }

    console.log('=== AGGREGATION RESULTS ===');
    console.log('Overall Similarity:', overallSimilarity, 'Status:', status, 'Risk:', riskLevel, 'Spoofing:', spoofingRiskLevel);

    // Update submission with results
    const { error: updateError } = await supabase
      .from('submissions')
      .update({
        ai_similarity_score: overallSimilarity,
        ai_confidence_score: confidenceScore,
        ai_risk_level: riskLevel,
        status: status,
        verified_at: new Date().toISOString(),
        ai_analysis_details: {
          algorithm_version: '8.0-consistency',
          page_count: pageResults.length,
          overall_similarity_score: overallSimilarity,
          consistency_category: overallCategory,
          valid_pages: assignmentResult.valid_pages,
          invalid_pages: assignmentResult.invalid_pages,
          same_writer: overallSameWriter,
          confidence_level: overallConfidence,
          has_typed_content: hasTypedContent,
          has_different_writer: hasDifferentWriter,
          aggregation_method: 'v8_valid_pages_60_percent_average_40_percent_minimum',
          page_results: pageResults,
          final_reasoning: finalReasoning,
          rare_feature_matches: totalRareMatches,
          common_feature_matches: totalCommonMatches,
          evidence_strength: overallEvidenceStrength,
          threshold_used: lastComparisonResult?.threshold_used ?? 70,
          spoofing_risk: spoofingRiskLevel,
          weighted_breakdown: lastComparisonResult?.weighted_breakdown,
          critical_flags: [
            ...(hasTypedContent ? ['typed_content_detected'] : []),
            ...(hasDifferentWriter ? ['different_writer_detected'] : []),
            ...(spoofingRiskLevel === 'high' ? ['spoofing_detected'] : []),
          ]
        },
        page_verification_results: pageResults,
        ai_flagged_sections: [
          ...(hasTypedContent ? ['typed_content_detected'] : []),
          ...(hasDifferentWriter ? ['different_writer_detected'] : []),
          ...(spoofingRiskLevel === 'high' ? ['potential_spoofing'] : []),
        ],
      })
      .eq('id', submission_id);

    if (updateError) throw updateError;

    console.log('=== VERIFICATION v7.0-MASTERPIECE COMPLETE ===');

    return new Response(JSON.stringify({
      success: true,
      similarity_score: overallSimilarity,
      consistency_category: overallCategory,
      same_writer: overallSameWriter,
      risk_level: riskLevel,
      status: status,
      page_count: pageResults.length,
      page_results: pageResults,
      spoofing_risk: spoofingRiskLevel,
      message: finalReasoning
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error: any) {
    console.error('Verification error:', error);
    
    return new Response(JSON.stringify({
      success: false,
      error: error.message,
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
