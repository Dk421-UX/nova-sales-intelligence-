export const DATASET_CATEGORIES = [
  'CUSTOMERS',
  'CUSTOMER_CONTACTS',
  'PROJECTS',
  'PROPERTIES',
  'BUILDINGS',
  'FLOORS',
  'INVENTORY',
  'PURCHASE_RECORDS',
  'CUSTOMER_INTERACTIONS',
  'FOLLOW_UPS',
  'ENQUIRIES',
  'OTHER_UNKNOWN',
] as const;

export type DatasetCategory = typeof DATASET_CATEGORIES[number];

export const INGESTION_LIFECYCLE_STATUSES = [
  'UPLOADED',
  'ANALYZING',
  'READY_FOR_REVIEW',
  'APPROVED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'PARTIALLY_COMPLETED',
  'NEEDS_ATTENTION',
] as const;

export type IngestionLifecycleStatus = typeof INGESTION_LIFECYCLE_STATUSES[number];

export type FieldDataType =
  | 'string'
  | 'phone'
  | 'email'
  | 'date'
  | 'number'
  | 'currency'
  | 'boolean'
  | 'enum';

export type ValidationTier = 'VALID' | 'WARNING' | 'INVALID' | 'NEEDS_REVIEW';
export type DuplicateMatchTier = 'NO_MATCH' | 'POSSIBLE_MATCH' | 'PROBABLE_DUPLICATE' | 'EXACT_DUPLICATE';
export type RowOutcomeStatus = 'PENDING' | 'APPLIED' | 'SKIPPED' | 'FAILED';

export interface CanonicalFieldDefinition {
  key: string;
  label: string;
  dataType: FieldDataType;
  synonyms: string[];
  allowedValues?: readonly string[];
  sensitive?: boolean;
  description: string;
}

export interface CategorySchemaDefinition {
  category: DatasetCategory;
  label: string;
  description: string;
  requiredFields: readonly string[];
  recommendedFields: readonly string[];
  optionalFields: readonly string[];
}

export interface MalformedRowNotice {
  rowIndex: number;
  columnCount: number;
  expectedColumnCount: number;
  reason: string;
}

export interface ParsedTabularFile {
  format: 'xlsx' | 'xls' | 'csv';
  encoding: string;
  delimiter?: string;
  sha256: string;
  sizeBytes: number;
  sheets: string[];
  selectedSheet: string;
  headerRowIndex: number; // 0-based
  rawHeaders: string[];
  normalizedHeaders: string[];
  totalRawRows: number;
  rows: Array<{ rowIndex: number; values: unknown[]; rawObject: Record<string, unknown> }>;
  malformedRows?: MalformedRowNotice[];
}

export interface DatasetClassificationResult {
  category: DatasetCategory;
  confidence: number;
  uncertain: boolean;
  runnerUpCategory: DatasetCategory | null;
  runnerUpConfidence: number;
  reasons: string[];
  scores: Array<{ category: DatasetCategory; score: number }>;
}

export interface ColumnMappingCandidate {
  sourceIndex: number;
  sourceHeader: string;
  normalizedHeader: string;
  canonicalField: string; // 'unmapped' when unmapped
  confidence: number;
  matchMethod: 'MANUAL_OVERRIDE' | 'TEMPLATE' | 'EXACT_SYNONYM' | 'TOKEN_MATCH' | 'UNMAPPED';
  ambiguousAlternatives: Array<{ canonicalField: string; score: number }>;
  inferredType: FieldDataType | 'empty' | 'mixed';
  sampleValues: string[]; // Masked if sensitive
}

export interface MappingDetectionResult {
  mappings: ColumnMappingCandidate[];
  hasAmbiguousMappings: boolean;
  missingRequiredFields: string[];
  unmappedColumns: string[];
  isValidMapping: boolean;
}

export interface NormalizedFieldResult<T = unknown> {
  raw: unknown;
  normalized: T | null;
  status: 'OK' | 'EMPTY' | 'INVALID';
  error?: string;
  warning?: string;
}

export interface ValidationIssue {
  rowIndex: number;
  sourceColumn: string;
  canonicalField: string;
  maskedValue: string;
  severity: 'ERROR' | 'WARNING' | 'REVIEW';
  code: string;
  message: string;
  suggestedCorrection?: string;
}

export interface DuplicateCandidateMatch {
  matchTier: Exclude<DuplicateMatchTier, 'NO_MATCH'>;
  signalType: string;
  matchKey: string;
  conflictingRowIndex?: number;
  existingEntityType?: string;
  existingEntityId?: string;
  summary: string;
}

export interface ColumnProfile {
  sourceHeader: string;
  canonicalField: string;
  inferredType: FieldDataType | 'empty' | 'mixed';
  nonEmptyCount: number;
  emptyCount: number;
  completenessPct: number;
  uniqueCount: number;
  invalidCount: number;
  outlierCount: number;
  minNumeric?: number;
  maxNumeric?: number;
}

export interface DatasetProfileSummary {
  totalRows: number;
  emptyRows: number;
  validRows: number;
  warningRows: number;
  invalidRows: number;
  needsReviewRows: number;
  exactDuplicateRows: number;
  probableDuplicateRows: number;
  possibleMatchRows: number;
  overallCompletenessPct: number;
  qualityScore: number; // 0-100
  columns: ColumnProfile[];
}

export interface AnalyzedRowResult {
  rowIndex: number;
  rawObject: Record<string, unknown>;
  normalizedObject: Record<string, unknown>;
  validationTier: ValidationTier;
  legacyValidationStatus: 'VALID' | 'INVALID' | 'CONFLICT' | 'DUPLICATE' | 'MISSING';
  issues: ValidationIssue[];
  duplicateStatus: DuplicateMatchTier;
  duplicateMatches: DuplicateCandidateMatch[];
}

export interface IngestionAnalysisResult {
  importId: string;
  organizationId: string;
  filename: string;
  format: 'xlsx' | 'xls' | 'csv';
  encoding: string;
  delimiter?: string;
  sha256: string;
  sizeBytes: number;
  storageKey: string;
  sheets: string[];
  selectedSheet: string;
  headerRowIndex: number;
  classification: DatasetClassificationResult;
  mapping: MappingDetectionResult;
  profile: DatasetProfileSummary;
  inferredSchema?: any[];
  aiHints?: Record<string, { suggestedField: string; rationale: string }>;
  relationshipSuggestions?: any[];
  rows: AnalyzedRowResult[];
  lifecycleStatus: IngestionLifecycleStatus;
  reusedExistingImport?: boolean;
}
