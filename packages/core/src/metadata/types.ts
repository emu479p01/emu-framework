/**
 * Metadata type definitions — the heart of the framework.
 * Apps declare tables/enums/forms/menus as JSON files matching these shapes,
 * and the framework generates schema, data API, and UI from them.
 */

export type FieldType =
  | 'string'
  | 'int'
  | 'real'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'enum'
  | 'reference';

/** Stable generic-API representation for a configured encrypted field. */
export const ENCRYPTED_FIELD_MASK = '••••••••';

export interface FieldReferenceMeta {
  table: string;
  displayField?: string;
  displayFields?: string[];
  filters?: ReferenceFilterMeta[];
  onDelete?: 'restrict' | 'cascade' | 'setNull';
  /** Fields to copy from the referenced record onto this record when the reference is selected. */
  copyFields?: { from: string; to: string }[];
}

export interface ReferenceFilterMeta {
  field: string;
  operator: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains';
  value: ReferenceFilterValueSource;
}

export type ReferenceFilterValueSource =
  | string | number | boolean | null
  | { source: 'record'; field: string }
  | { source: 'lookup'; field: string; lookupField: string };

export interface FieldMeta {
  name: string;
  type: FieldType;
  label?: string;
  mandatory?: boolean;
  readOnly?: boolean;
  allowEdit?: boolean;
  allowEditOnCreate?: boolean;
  maxLength?: number;
  /** Render this string as a multi-line editor while preserving newline characters. */
  multiline?: boolean;
  /** Encrypt this string at rest. Generic APIs expose only a configured-value mask. */
  encrypted?: boolean;
  enumName?: string;
  reference?: FieldReferenceMeta;
  default?: string | number | boolean | null;
}

export interface IndexMeta {
  name: string;
  fields: string[];
  unique?: boolean;
}

/** Layer priority — higher layers override lower layers. */
export type LayerType = 'SYS' | 'ISV' | 'LOC' | 'DEV' | 'CUS';
export const LAYER_ORDER: readonly LayerType[] = ['SYS', 'ISV', 'LOC', 'DEV', 'CUS'] as const;

// ---- locales ----

/** Locale used when an app manifest does not declare `defaultLocale`. */
export const DEFAULT_LOCALE = 'en';

/** Structural BCP-47-style tag pattern shared by artifact schemas and validation. */
export const LOCALE_PATTERN = '^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$';
const LOCALE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/**
 * Validates and canonicalizes a BCP-47 locale tag (e.g. 'th-th' → 'th-TH')
 * with Intl.getCanonicalLocales. Throws a validation error naming `field`
 * when the tag is not a valid locale.
 */
export function normalizeLocale(value: string, field = 'locale'): string {
  const candidate = value.trim();
  if (!candidate) throw new Error(`${field}: locale tag is required`);
  try {
    const [canonical] = Intl.getCanonicalLocales(candidate);
    if (typeof canonical !== 'string' || !LOCALE_TAG.test(canonical)) throw new RangeError('unsupported tag shape');
    return canonical;
  } catch {
    throw new Error(`${field}: '${value}' is not a valid BCP-47 locale tag`);
  }
}

/** Lower-case primary language subtag of a locale ('th-TH' → 'th'). */
export function localeBase(locale: string): string {
  return locale.trim().toLowerCase().split('-')[0] ?? locale;
}
export const DEFAULT_LAYER: LayerType = 'SYS';
export function layerIndex(layer: LayerType): number { return LAYER_ORDER.indexOf(layer); }
export function canExtendLayer(source: LayerType, target: LayerType): boolean { return layerIndex(source) > layerIndex(target); }
export function metadataNamePart(value: string): string { return value.replace(/[^a-z0-9]/gi, ''); }
export function appNamePrefix(app: string): string { return app === 'system' ? 'FW' : metadataNamePart(app.split('.')[0]).toUpperCase(); }
export function canonicalExtensionName(app: string, model: string, target: string): string {
  return `${appNamePrefix(app)}_${metadataNamePart(model)}_${target}_Extension`;
}

/** Safe, code-owned icon catalog used by app manifests and navigation metadata. */
export const ICON_NAMES = [
  'app', 'grid', 'users', 'settings', 'database', 'table', 'chart', 'shield', 'wrench', 'file',
] as const;
export type IconName = (typeof ICON_NAMES)[number];
export function isIconName(value: unknown): value is IconName {
  return typeof value === 'string' && (ICON_NAMES as readonly string[]).includes(value);
}

export interface TableMeta {
  kind: 'table';
  name: string;
  app?: string;
  label?: string;
  titleField?: string;
  fields: FieldMeta[];
  indexes?: IndexMeta[];
  layer?: LayerType;
  model?: string;
}

export interface EnumValueMeta {
  name: string;
  value: number;
  label?: string;
}

export interface EnumMeta {
  kind: 'enum';
  name: string;
  app?: string;
  label?: string;
  values: EnumValueMeta[];
  layer?: LayerType;
  model?: string;
}

export interface AggregateMeta {
  fn: 'count' | 'sum' | 'avg';
  /** Required for sum/avg; ignored for count. */
  field?: string;
  label?: string;
}

export interface FormLineGridMeta {
  id?: string;
  label?: string;
  hidden?: boolean;
  order?: number;
  table: string;
  refField: string;
  fields: string[];
  aggregates?: AggregateMeta[];
  actions?: FormAction[];
}

export interface FormGroupMeta {
  id?: string;
  label?: string;
  hidden?: boolean;
  order?: number;
  fields: string[];
}

export interface FormAction {
  id?: string;
  hidden?: boolean;
  order?: number;
  label: string;
  /** Legacy function target. New metadata should use type + target. */
  action?: string;
  type?: 'function' | 'report' | 'picker';
  target?: string;
  privilege?: string;
  /** Server-computed UI state; not normally authored in metadata. */
  disabled?: boolean;
  /** Show this action before the record has been inserted. */
  showOnCreate?: boolean;
  picker?: PickerActionMeta;
}

export type PickerValueSource =
  | string | number | boolean | null
  | { source: 'record' | 'line'; field: string };

export interface PickerFilterMeta {
  field: string;
  operator: ReferenceFilterMeta['operator'];
  value: PickerValueSource;
}

export interface PickerActionMeta {
  table: string;
  columns: string[];
  searchFields?: string[];
  filters?: PickerFilterMeta[];
  multiple?: boolean;
  allocation?: {
    availableField: string;
    quantityLabel?: string;
  };
}

export interface FormMeta {
  kind: 'form';
  name: string;
  app?: string;
  table: string;
  label?: string;
  actions?: FormAction[];
  listFields?: string[];
  /** Columns users may select when filtering the list. Defaults to listFields. */
  filterFields?: string[];
  groups?: FormGroupMeta[];
  /** Reusable charts rendered after field groups and before line grids. */
  charts?: FormChartMeta[];
  lines?: FormLineGridMeta[];
  layer?: LayerType;
  model?: string;
}

export interface MenuItemMeta {
  id?: string;
  /** Preferred v0.1.6 visibility flag. Omitted means visible. */
  visible?: boolean;
  /** Legacy visibility flag retained for read compatibility. `visible` wins when both are present. */
  hidden?: boolean;
  order?: number;
  /** menuExtension-only anchor for adding this root delta item below an inherited group. */
  parentId?: string;
  label?: string;
  icon?: IconName;
  form?: string;
  route?: string;
  action?: string;
  target?:
    | { type: 'group' }
    | { type: 'form' | 'function' | 'report'; name: string };
  items?: MenuItemMeta[];
}

export interface MenuMeta {
  kind: 'menu';
  name: string;
  app?: string;
  label?: string;
  items: MenuItemMeta[];
  layer?: LayerType;
  model?: string;
}

// ---- security ----

export interface TablePermission {
  table: string;
  read?: boolean;
  create?: boolean;
  update?: boolean;
  delete?: boolean;
}

export interface PrivilegeMeta {
  kind: 'privilege';
  name: string;
  app?: string;
  label?: string;
  tablePermissions?: TablePermission[];
  forms?: string[];
  functions?: string[];
  reports?: string[];
  views?: string[];
  layer?: LayerType;
  model?: string;
}

export interface DutyMeta {
  kind: 'duty';
  name: string;
  app?: string;
  label?: string;
  privileges: string[];
  layer?: LayerType;
  model?: string;
}

export interface RoleMeta {
  kind: 'role';
  name: string;
  app?: string;
  label?: string;
  duties?: string[];
  privileges?: string[];
  layer?: LayerType;
  model?: string;
}

// ---- extensions ----

export interface TableExtensionMeta {
  kind: 'tableExtension';
  name: string;
  app?: string;
  table: string;
  fields?: FieldMeta[];
  indexes?: IndexMeta[];
  fieldOverrides?: FieldUiOverrideMeta[];
  layer?: LayerType;
  model?: string;
}

export interface FormExtensionMeta {
  kind: 'formExtension';
  name: string;
  app?: string;
  form: string;
  listFields?: string[];
  filterFields?: string[];
  groups?: FormGroupMeta[];
  charts?: FormChartMeta[];
  actions?: FormAction[];
  lines?: FormLineGridMeta[];
  /** Delta-only overrides for inherited line grids. Relationship identity (table/refField) is immutable. */
  lineOverrides?: FormLineOverrideMeta[];
  elementOverrides?: PresentationOverrideMeta[];
  layer?: LayerType;
  model?: string;
}

export interface FormLineOverrideMeta extends PresentationOverrideMeta {
  fields?: string[];
  aggregates?: AggregateMeta[];
  actions?: FormAction[];
}

export interface MenuExtensionMeta {
  kind: 'menuExtension';
  name: string;
  app?: string;
  menu: string;
  /** Items appended at the menu root (v0.1.4-compatible behavior). */
  items?: MenuItemMeta[];
  /** Items inserted below an inherited submenu selected by its stable-id path. */
  insertions?: MenuPathInsertionMeta[];
  itemOverrides?: MenuItemOverrideMeta[];
  layer?: LayerType;
  model?: string;
}

export interface EnumExtensionMeta {
  kind: 'enumExtension';
  name: string;
  app?: string;
  enum: string;
  values: EnumValueMeta[];
  valueOverrides?: { name: string; label: string }[];
  layer?: LayerType;
  model?: string;
}

export interface PrivilegeExtensionMeta {
  kind: 'privilegeExtension';
  name: string;
  app?: string;
  privilege: string;
  tablePermissions?: TablePermission[];
  forms?: string[];
  functions?: string[];
  reports?: string[];
  views?: string[];
  layer?: LayerType;
  model?: string;
}

export interface DutyExtensionMeta {
  kind: 'dutyExtension';
  name: string;
  app?: string;
  duty: string;
  privileges?: string[];
  layer?: LayerType;
  model?: string;
}

export interface RoleExtensionMeta {
  kind: 'roleExtension';
  name: string;
  app?: string;
  role: string;
  duties?: string[];
  privileges?: string[];
  layer?: LayerType;
  model?: string;
}

export interface ScriptMeta {
  kind: 'script';
  name: string;
  app?: string;
  label?: string;
  code: string;
  layer?: LayerType;
  model?: string;
}

export interface ScriptExtensionMeta {
  kind: 'scriptExtension';
  name: string;
  app?: string;
  script: string;
  code: string;
  layer?: LayerType;
  model?: string;
}

export interface FunctionMeta {
  kind: 'function';
  name: string;
  app?: string;
  label?: string;
  /** Function body compiled as (ctx, args) with `kernel` also in scope; registered as a kernel action. */
  code: string;
  /** Transactional is synchronous and atomic; async supports await and external integrations. */
  executionMode?: 'transactional' | 'async';
  /** Images are attached to an existing record before calling the Function. */
  imageInput?: { table: string; recordIdArgument: string; multiple?: boolean };
  privileges?: string[];
  layer?: LayerType;
  model?: string;
}

// ---- PDF report designer ----

export type ReportElementType = 'text' | 'field' | 'image' | 'line' | 'rect';

export interface ReportElementStyle {
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  align?: 'left' | 'center' | 'right';
  color?: string;
  borderWidth?: number;
  borderColor?: string;
  borderStyle?: 'solid' | 'dashed' | 'dotted' | 'none';
  fontFamily?: string;
}

export interface ReportImageMeta {
  source: 'asset' | 'attachment';
  /** Embedded design asset id for source=asset. */
  assetId?: string;
  /** Attachment id stored in a field on the current record. */
  attachmentIdField?: string;
  /** Or select an image attachment on the current record by its display name. */
  attachmentName?: string;
  fit?: 'stretch' | 'contain' | 'cover' | 'original';
  horizontalAlign?: 'left' | 'center' | 'right';
  verticalAlign?: 'top' | 'middle' | 'bottom';
}

export interface ReportElementMeta {
  /** Stable id within the report, used by the canvas editor. */
  id: string;
  type: ReportElementType;
  /** Absolute position/size in points, relative to the top-left of the band. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Literal content for 'text' elements. */
  text?: string;
  /** Bound field path for 'field' elements — "field" on the main datasource, or "table.field" for a line source. */
  field?: string;
  /** Formatting token (e.g. date/number format) applied to a 'field' element's value. */
  format?: string;
  image?: ReportImageMeta;
  style?: ReportElementStyle;
}

/** pageHeader/pageFooter remain accepted for v0.1.4 report compatibility. */
export type ReportBandKind = 'pageHeader' | 'header' | 'detail' | 'footer' | 'pageFooter';
export type ReportBandDisplay = 'firstPage' | 'everyPage' | 'lastPage';

export interface ReportTablixCellStyle {
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  align?: 'left' | 'center' | 'right';
  color?: string;
  backgroundColor?: string;
  padding?: number;
  fontFamily?: string;
}

export interface ReportTablixColumnMeta {
  field: string;
  label?: string;
  /** Width in points. Omit to share the remaining width. */
  width?: number;
  align?: 'left' | 'center' | 'right';
  format?: string;
}

export interface ReportTablixMeta {
  columns: ReportTablixColumnMeta[];
  headerHeight?: number;
  rowHeight?: number;
  headerStyle?: ReportTablixCellStyle;
  rowStyle?: ReportTablixCellStyle;
  border?: { width?: number; color?: string };
}

export interface ReportBandMeta {
  kind: ReportBandKind;
  /** Defaults to firstPage for header and lastPage for footer. */
  displayOn?: ReportBandDisplay;
  /** Freeform is the legacy/default canvas layout. */
  layout?: 'freeform' | 'tablix';
  /** Band height in points. */
  height: number;
  elements: ReportElementMeta[];
  tablix?: ReportTablixMeta;
}

export interface ReportLineSourceMeta {
  /** Child/related table for a repeating detail section, e.g. invoice lines. */
  table: string;
  /** FK field on `table` pointing back to a record of the report's main dataSource. */
  refField: string;
  bands: ReportBandMeta[];
}

export interface ReportPageMeta {
  size?: 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal' | 'Custom';
  orientation?: 'portrait' | 'landscape';
  /** Required for Custom, canonical points. */
  width?: number;
  /** Required for Custom, canonical points. */
  height?: number;
  /** [top, right, bottom, left], in points. */
  margins?: [number, number, number, number];
}

export interface ReportMeta {
  kind: 'report';
  name: string;
  app?: string;
  label?: string;
  /** Main table this report reads from — a single record (id filter) or a filtered/sorted list. */
  dataSource: string;
  privileges?: string[];
  defaultFont?: string;
  /** Layout v2 enables strict printable-area validation. */
  layoutVersion?: 1 | 2;
  /** Display/input unit only. Stored geometry always remains points. */
  designUnit?: 'cm' | 'in' | 'px';
  /** PNG/JPEG assets are embedded so metadata packages remain self-contained. */
  assets?: { id: string; name: string; mimeType: 'image/png' | 'image/jpeg'; dataBase64: string }[];
  page?: ReportPageMeta;
  bands: ReportBandMeta[];
  lineSources?: ReportLineSourceMeta[];
  parameters?: ReportParameterMeta[];
  layer?: LayerType;
  model?: string;
}

export interface ReportParameterMeta {
  field: string;
  operator?: 'eq' | 'from' | 'to';
  label?: string;
  required?: boolean;
}

export interface MenuPathInsertionMeta {
  /** Stable menu item ids from the root to the destination submenu. */
  path: string[];
  items: MenuItemMeta[];
}

export interface MenuItemOverrideMeta extends PresentationOverrideMeta {
  icon?: IconName;
  target?: MenuItemMeta['target'];
  visible?: boolean;
}

/** Resolve authored menu visibility without granting any security permission. */
export function isMenuItemVisible(item: Pick<MenuItemMeta, 'visible' | 'hidden'>): boolean {
  return item.visible ?? item.hidden !== true;
}

export interface PresentationOverrideMeta {
  targetId: string;
  label?: string;
  hidden?: boolean;
  order?: number;
}

export interface FieldUiOverrideMeta {
  field: string;
  label?: string;
  readOnly?: boolean;
  allowEdit?: boolean;
  allowEditOnCreate?: boolean;
  multiline?: boolean;
  encrypted?: boolean;
}

// ---- localization and document data entities ----

/** Additive label resources. Keys remain stable while labels may change by locale. */
export interface TranslationMeta {
  kind: 'translation';
  name: string;
  app?: string;
  locale: string;
  resources: Record<string, string>;
  layer?: LayerType;
  model?: string;
}

export interface DataEntityLineMeta {
  name: string;
  table: string;
  parentReference: string;
  fields: string[];
  lineKeys: string[];
}

export interface DataEntityMeta {
  kind: 'dataEntity';
  name: string;
  app?: string;
  label?: string;
  rootTable: string;
  businessKey: string[];
  fields: string[];
  lines?: DataEntityLineMeta[];
  archiveEligible?: boolean;
  businessDateField?: string;
  layer?: LayerType;
  model?: string;
}

/** Additional fields appended to one existing Data Entity line. */
export interface DataEntityLineExtensionMeta {
  name: string;
  fields: string[];
}

/**
 * Additive Data Entity extension. Appends root fields, new lines, or extra
 * fields on existing lines. Root table, business key, line relationships and
 * archive settings of the base entity can never be changed here.
 */
export interface DataEntityExtensionMeta {
  kind: 'dataEntityExtension';
  name: string;
  app?: string;
  model?: string;
  layer?: LayerType;
  dataEntity: string;
  fields?: string[];
  lines?: DataEntityLineMeta[];
  lineExtensions?: DataEntityLineExtensionMeta[];
}

// ---- declarative views and reusable charts ----

export type ViewParameterType = 'string' | 'int' | 'real' | 'boolean' | 'date' | 'datetime';
export type ViewAggregate = 'count' | 'sum' | 'avg' | 'min' | 'max';

export interface ViewParameterMeta {
  name: string;
  type: ViewParameterType;
  required?: boolean;
}

export interface ViewSourceMeta {
  table: string;
  alias: string;
}

export interface ViewJoinMeta {
  type: 'inner' | 'left';
  table: string;
  alias: string;
  on: { left: string; right: string }[];
}

export interface ViewColumnMeta {
  name: string;
  label?: string;
  expression:
    | { type: 'field'; ref: string }
    | { type: 'aggregate'; fn: ViewAggregate; ref?: string };
}

export type ViewFilterLiteral = string | number | boolean | null;
export interface ViewFilterMeta {
  ref: string;
  operator: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'in';
  value: ViewFilterLiteral | ViewFilterLiteral[] | { parameter: string };
}

export interface ViewMeta {
  kind: 'view';
  name: string;
  app?: string;
  label?: string;
  source: ViewSourceMeta;
  joins?: ViewJoinMeta[];
  columns: ViewColumnMeta[];
  parameters?: ViewParameterMeta[];
  filters?: ViewFilterMeta[];
  groupBy?: string[];
  orderBy?: { column: string; direction?: 'asc' | 'desc' }[];
  layer?: LayerType;
  model?: string;
}

export interface ViewExtensionMeta {
  kind: 'viewExtension';
  name: string;
  app?: string;
  view: string;
  joins?: ViewJoinMeta[];
  columns?: ViewColumnMeta[];
  filters?: ViewFilterMeta[];
  orderBy?: { column: string; direction?: 'asc' | 'desc' }[];
  columnOverrides?: { column: string; label: string }[];
  layer?: LayerType;
  model?: string;
}

export interface ChartExtensionMeta {
  kind: 'chartExtension';
  name: string;
  app?: string;
  chart: string;
  measures?: ChartMeasureMeta[];
  label?: string;
  legend?: boolean;
  stacked?: boolean;
  measureOverrides?: { field: string; label?: string; color?: string }[];
  layer?: LayerType;
  model?: string;
}

export interface FunctionExtensionMeta {
  kind: 'functionExtension';
  name: string;
  app?: string;
  function: string;
  code: string;
  layer?: LayerType;
  model?: string;
}

export interface ChartMeasureMeta {
  field: string;
  label?: string;
  color?: string;
}

export interface ChartMeta {
  kind: 'chart';
  name: string;
  app?: string;
  label?: string;
  type: 'bar' | 'line' | 'pie' | 'donut' | 'kpi';
  view: string;
  dimension?: string;
  measures: ChartMeasureMeta[];
  legend?: boolean;
  stacked?: boolean;
  layer?: LayerType;
  model?: string;
}

export interface FormChartParameterBindingMeta {
  parameter: string;
  source: 'record' | 'literal';
  field?: string;
  value?: ViewFilterLiteral;
}

export interface FormChartMeta {
  id?: string;
  label?: string;
  hidden?: boolean;
  order?: number;
  chart: string;
  width?: 'half' | 'full';
  parameterBindings?: FormChartParameterBindingMeta[];
}

export interface AppManifest {
  name: string;
  label?: string;
  /** Default display locale for this app's artifacts (BCP-47; 'en' when omitted). */
  defaultLocale?: string;
  icon?: IconName;
  dependsOn?: string[];
  /** Model definitions: name → layer */
  models?: { name: string; label?: string; layer: LayerType; license?: { vendor: string } }[];
}

export type AnyMeta =
  | TableMeta
  | EnumMeta
  | FormMeta
  | MenuMeta
  | PrivilegeMeta
  | DutyMeta
  | RoleMeta
  | TableExtensionMeta
  | FormExtensionMeta
  | MenuExtensionMeta
  | EnumExtensionMeta
  | PrivilegeExtensionMeta
  | DutyExtensionMeta
  | RoleExtensionMeta
  | ScriptExtensionMeta
  | ViewExtensionMeta
  | ChartExtensionMeta
  | FunctionExtensionMeta
  | ScriptMeta
  | FunctionMeta
  | ReportMeta
  | TranslationMeta
  | DataEntityMeta
  | DataEntityExtensionMeta
  | ViewMeta
  | ChartMeta;

/** All extension kinds (accumulate into base, never override). */
export const EXTENSION_KINDS = new Set([
  'tableExtension',
  'formExtension',
  'menuExtension',
  'enumExtension',
  'privilegeExtension',
  'dutyExtension',
  'roleExtension',
  'scriptExtension',
  'viewExtension',
  'chartExtension',
  'functionExtension',
  'dataEntityExtension',
]);

/** All non-extension kinds (can override by layer). */
export const BASE_KINDS = new Set([
  'table',
  'enum',
  'form',
  'menu',
  'privilege',
  'duty',
  'role',
  'script',
  'function',
  'report',
  'translation',
  'dataEntity',
  'view',
  'chart',
]);

export const SYSTEM_FIELD_ALIASES = {
  sys_createdBy: 'createdBy', sys_createdAt: 'createdAt',
  sys_modifiedBy: 'modifiedBy', sys_modifiedAt: 'modifiedAt',
} as const;
export function storageField(name: string): string {
  return Object.prototype.hasOwnProperty.call(SYSTEM_FIELD_ALIASES, name)
    ? SYSTEM_FIELD_ALIASES[name as keyof typeof SYSTEM_FIELD_ALIASES] : name;
}
export const SYSTEM_FIELDS = ['id', 'createdAt', 'createdBy', 'modifiedAt', 'modifiedBy', ...Object.keys(SYSTEM_FIELD_ALIASES)] as const;
/** Virtual fields: never add these aliases to physical table definitions. */
export const SYSTEM_FIELD_META: FieldMeta[] = [
  { name: 'id', type: 'int', label: 'Record ID', readOnly: true },
  ...Object.entries(SYSTEM_FIELD_ALIASES).map(([name, column]): FieldMeta => ({
    name, type: column.endsWith('At') ? 'datetime' : 'string',
    label: ({ createdBy: 'Created by', createdAt: 'Created date/time', modifiedBy: 'Modified by', modifiedAt: 'Modified date/time' })[column], readOnly: true,
  })),
];
export function systemFieldMeta(name: string): FieldMeta | undefined {
  const field = SYSTEM_FIELD_META.find((entry) => storageField(entry.name) === storageField(name));
  return field ? { ...field, name } : undefined;
}
export function fieldsWithSystem(table: Pick<TableMeta, 'fields'>): FieldMeta[] {
  return [...table.fields, ...SYSTEM_FIELDS.filter((name) => !table.fields.some((f) => f.name === name)).map((name) => systemFieldMeta(name)!)];
}
export type SystemField = (typeof SYSTEM_FIELDS)[number];

/**
 * Boolean fields whose unset value is stored as false (0). A boolean inside a unique index keeps NULL,
 * because SQLite treats NULLs in a unique index as distinct and apps may rely on that.
 */
export function falseWhenUnsetBooleans(table: TableMeta): FieldMeta[] {
  const unique = new Set((table.indexes ?? []).filter((index) => index.unique).flatMap((index) => index.fields));
  return table.fields.filter((field) => field.type === 'boolean' && !unique.has(field.name));
}
