import type { IssueT } from '../contract/common.js';
import type { ModelDoc, TextureInfo } from '../doc/model-doc.js';
import { TextureDecoder } from '../image/texture-source.js';
import { RULES, ruleInfo, type RuleSet } from './rules.js';
import type { JavaRotationRules } from './java-version.js';

export type Severity = IssueT['severity'];
const RULE_IDS = RULES.map((r) => r.id);
const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export function severityRank(s: Severity): number {
  return SEVERITY_RANK[s];
}

interface Found {
  issue: IssueT;
  /** Outliner position of the node, Infinity for issues about textures / the whole model. */
  order: number;
  ruleIndex: number;
}

/**
 * Collects the issues of one validation run: applies the rule filter and the scope, tags nodes with
 * path and short id, and sorts (severity, outliner order, rule order).
 */
export class Reporter {
  /** Texture infos in model order (index = face texture value). */
  readonly textures: TextureInfo[];
  /** Texture pixels this run decodes, within the per-call budget (D-FIX-TEXTURE-BUDGET). */
  readonly textureImages = new TextureDecoder();
  private readonly found: Found[] = [];
  private readonly orderOf = new Map<string, number>();
  private readonly ruleIndex = new Map<string, number>();

  constructor(
    readonly doc: ModelDoc,
    readonly set: RuleSet,
    readonly rotationRules: JavaRotationRules,
    private readonly ruleFilter: ReadonlySet<string> | null,
    private readonly scope: ReadonlySet<string> | null,
  ) {
    this.textures = doc.textures();
    doc.order().forEach((u, i) => this.orderOf.set(u, i));
    let i = 0;
    for (const id of RULE_IDS) this.ruleIndex.set(id, i++);
  }

  /** Is the rule applicable to this rule set and not filtered out? */
  enabled(id: string): boolean {
    if (this.ruleFilter && !this.ruleFilter.has(id)) return false;
    return ruleInfo(id).sets.includes(this.set);
  }

  /** Is the node inside the requested scope? (always true without scope) */
  inScope(uuid: string): boolean {
    return this.scope === null || this.scope.has(uuid);
  }

  /** Reports an issue about a node. Silently ignored when the rule is disabled or the node is out of scope. */
  node(rule: string, uuid: string, message: string, opts: { severity?: Severity; ops?: Record<string, unknown>[]; other?: string } = {}): void {
    if (!this.enabled(rule) || !this.inScope(uuid)) return;
    const n = this.doc.getNode(uuid);
    const issue: IssueT = { rule, severity: opts.severity ?? ruleInfo(rule).defaultSeverity, message, path: n.path, id: n.id };
    if (opts.other) issue.other_id = this.doc.shortId(opts.other);
    if (opts.ops && opts.ops.length) issue.suggested_ops = opts.ops;
    this.found.push({ issue, order: this.orderOf.get(uuid) ?? Infinity, ruleIndex: this.ruleIndex.get(rule) ?? 0 });
  }

  /** Reports an issue about the whole model (no path or id; skipped in scoped runs). */
  model(rule: string, message: string, opts: { severity?: Severity } = {}): void {
    if (!this.enabled(rule) || this.scope !== null) return;
    const issue: IssueT = { rule, severity: opts.severity ?? ruleInfo(rule).defaultSeverity, message };
    this.found.push({ issue, order: Infinity, ruleIndex: this.ruleIndex.get(rule) ?? 0 });
  }

  /** Reports an issue about a texture (path omitted, id = texture short id). */
  texture(rule: string, textureUuid: string, message: string, opts: { severity?: Severity; textureOps?: Record<string, unknown>[] } = {}): void {
    if (!this.enabled(rule) || this.scope !== null) return;
    const issue: IssueT = {
      rule,
      severity: opts.severity ?? ruleInfo(rule).defaultSeverity,
      message,
      id: this.doc.shortId(textureUuid),
    };
    if (opts.textureOps?.length) issue.suggested_texture_ops = opts.textureOps;
    this.found.push({ issue, order: Infinity, ruleIndex: this.ruleIndex.get(rule) ?? 0 });
  }

  /** Issues sorted by severity, then outliner order, then rule order. */
  sorted(): IssueT[] {
    return this.found
      .slice()
      .sort(
        (a, b) =>
          SEVERITY_RANK[a.issue.severity] - SEVERITY_RANK[b.issue.severity] ||
          a.order - b.order ||
          a.ruleIndex - b.ruleIndex,
      )
      .map((f) => f.issue);
  }
}
