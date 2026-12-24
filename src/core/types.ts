export type WriteMode = "fill_if_empty" | "update";

export type TriageMode = "write_flags" | "skip_flags" | "apply_best_guess";

export type ExistingValueMode =
  | "respect_rules"
  | "review_overwrites"
  | "overwrite_changed";

export type TimeRangePreset =
  | "all"
  | "last_7d"
  | "last_30d"
  | "last_90d"
  | "this_year"
  | "custom";

export type TimeRangeDateSource =
  | "auto"
  | "filename"
  | "frontmatter"
  | "mtime";

export interface BulkTimeRange {
  preset: TimeRangePreset;
  from?: string;
  to?: string;
  source?: TimeRangeDateSource;
  frontmatterField?: string;
}

export interface NoulFieldCriteria {
  true_description?: string;
  false_description?: string;
}

export interface NoulFieldRule {
  type: "noul";
  description?: string;
  instructions: string;
  write_mode?: WriteMode;
  threshold?: number;
  triage_mode?: TriageMode;
  criteria?: NoulFieldCriteria;
}

export interface ChoiceFieldRule {
  type: "choice";
  description?: string;
  instructions: string;
  criteria: Record<string, string>;
  write_mode?: WriteMode;
  threshold?: number;
  triage_mode?: TriageMode;
}

export interface ScoreFieldRule {
  type: "score";
  description?: string;
  instructions: string;
  criteria: string[];
  write_mode?: WriteMode;
  threshold?: number;
  triage_mode?: TriageMode;
}

export type FieldRule = NoulFieldRule | ChoiceFieldRule | ScoreFieldRule;

export interface TagRulesConfig {
  description?: string;
  threshold?: number;
  write_mode?: "append_tags";
  candidates: Record<string, string>;
}

export type FilterScalar = string | number | boolean;

export interface FilterOperatorCondition {
  eq?: FilterScalar;
  not_eq?: FilterScalar;
  in?: FilterScalar[];
  not_in?: FilterScalar[];
  contains?: string;
  contains_any?: string[];
  not_contains?: string;
  not_contains_any?: string[];
  exists?: boolean;
  before?: string;
  on_or_before?: string;
  after?: string;
  on_or_after?: string;
  lt?: number;
  lte?: number;
  gt?: number;
  gte?: number;
}

export type FilterClause = Record<string, FilterOperatorCondition>;

export type WhereFilterMode = "and" | "replace" | "ignore";

export interface RulesetConfig {
  description?: string;
  glob: string;
  exclude?: string[];
  where?: FilterClause;
  exclude_where?: FilterClause;
  version: number;
  track_body_hash?: boolean;
  auto_apply_threshold?: number;
  triage_mode?: TriageMode;
  fields: Record<string, FieldRule>;
  tag_rules?: TagRulesConfig;
}

export interface DecisionsConfig {
  model?: string;
  triage_mode?: TriageMode;
  date_fields?: string[];
  exclude?: string[];
  where?: FilterClause;
  exclude_where?: FilterClause;
  rulesets: Record<string, RulesetConfig>;
}

// Gemini Decisions API wire types
export interface NoulApiQuestion {
  type: "noul";
  instructions: string;
  criteria?: NoulFieldCriteria;
}

export interface ChoiceApiQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface ScoreApiQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

export type DecisionsApiQuestion =
  | NoulApiQuestion
  | ChoiceApiQuestion
  | ScoreApiQuestion;

export interface DecisionsApiRequest {
  model: string;
  input: string;
  questions: Record<string, DecisionsApiQuestion>;
}

export interface NoulApiAnswer {
  type: "noul";
  noul: number;
  confidence: number;
}

export interface ChoiceApiAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ScoreApiAnswer {
  type: "score";
  score: number;
  probabilities?: number[] | Record<string, number>;
  confidence: number;
}

export type DecisionsApiAnswer =
  | NoulApiAnswer
  | ChoiceApiAnswer
  | ScoreApiAnswer;

export interface DecisionsUsageMetadata {
  promptTokenCount?: number;
  totalTokenCount?: number;
}

export interface DecisionsApiResponse {
  answers: Record<string, DecisionsApiAnswer>;
  usageMetadata?: DecisionsUsageMetadata;
}

export interface HttpRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}

export interface HttpResponse {
  status: number;
  text: string;
  headers?: Record<string, string>;
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

// Evaluation output types
export type FieldEvaluationStatus =
  | "apply"
  | "triage"
  | "skip_existing"
  | "missing_answer";

export interface FieldEvaluation {
  field: string;
  type: FieldRule["type"];
  description?: string;
  status: FieldEvaluationStatus;
  writeMode?: WriteMode;
  hasCustomThreshold?: boolean;
  fieldTriageMode?: TriageMode;
  triageSkipped?: boolean;
  appliedBestGuess?: boolean;
  existingValue?: unknown;
  proposedValue?: unknown;
  wouldChange: boolean;
  meetsThreshold: boolean;
  delta?: number;
  probabilityOrConfidence: number;
  thresholdUsed: number;
  triageMessage?: string;
  detail?: string;
}

export interface TagEvaluation {
  tag: string;
  probability: number;
  thresholdUsed: number;
  status: "add" | "already_present" | "below_threshold" | "missing_answer";
}

export interface EvaluationPlan {
  rulesetId: string;
  description?: string;
  version: number;
  bodyHash?: string;
  stateStamp: string;
  fieldEvaluations: FieldEvaluation[];
  tagEvaluations: TagEvaluation[];
  fieldPatches: Record<string, unknown>;
  proposedOverwrites: Record<string, unknown>;
  tagsToAdd: string[];
  triageSuggestions: string[];
  defaultTriageMode?: TriageMode;
  rulesetThreshold?: number;
  nextDecisionsState?: string[];
  usageMetadata?: DecisionsUsageMetadata;
}
