import type { WorkflowDefinition, WorkflowNode } from '../workflow/types.js';

/**
 * A "write a technical getting-started article" workflow.
 *
 * The DAG mirrors how a human writes an intro tutorial, in stages:
 *
 *   topic ─┐
 *          ├─> outline ─> sections (parallel) ─> assemble ─> save
 *   (the  |      (heading    (one node per section,   (join into  (write to
 *    goal) |       + outline)  dispatched concurrently)  one article)  doc/)
 *
 * `nodes.<id>.output` references thread data through the stages, and the
 * parallel `sections` nodes exercise the engine's wave scheduling. Every LLM
 * node uses the injectable `llm` service (mock by default, deterministic), so
 * the workflow is fully reproducible without a network key.
 */
export interface ArticleSpec {
  /** The tutorial topic, e.g. "UI 入门". */
  readonly topic: string;
  /** Intended audience, e.g. "完全零基础的前端新手". */
  readonly audience: string;
  /** Section headings to generate, in order. */
  readonly sections: readonly string[];
}

/** Build the article-writing workflow definition for a given spec. */
export function buildArticleWorkflow(spec: ArticleSpec): WorkflowDefinition {
  const sectionIds = spec.sections.map((_, index) => `section${index + 1}`);

  const nodes: WorkflowNode[] = [
    {
      id: 'outline',
      type: 'llm_call',
      inputs: {
        system: '你是资深技术写作编辑，输出面向新手的入门教程大纲。',
        prompt: `为「${spec.topic}」写一份面向「${spec.audience}」的 step-by-step 入门教程大纲，按以下分节组织：${spec.sections.join('、')}。`,
      },
    },
  ];

  // One parallel section-writing node per heading. Each depends on `outline` so
  // the dependency chain exercises wave scheduling; the engine dispatches all
  // section nodes in one wave once outline completes.
  for (let i = 0; i < spec.sections.length; i++) {
    nodes.push({
      id: sectionIds[i] as string,
      type: 'llm_call',
      depends_on: ['outline'],
      inputs: {
        system: '你是技术文档作者，把大纲的对应分节展开成 step-by-step 正文。',
        prompt: `撰写「${spec.topic}」教程中「${spec.sections[i]}」这一节的 step-by-step 正文，包含可操作的步骤与示例。`,
      },
    });
  }

  nodes.push(
    {
      id: 'assemble',
      type: 'compose_article',
      depends_on: sectionIds,
      inputs: {
        title: `${spec.topic} step-by-step 入门教程`,
        // Whole-value references: each array element is `nodes.<id>.output`,
        // which the engine replaces with the section node's output object; the
        // compose executor then extracts the `.text` from each.
        sections: sectionIds.map((id) => `nodes.${id}.output`),
      },
    },
    {
      id: 'save',
      type: 'write_file',
      depends_on: ['assemble'],
      inputs: {
        path: 'doc/article.md',
        // The `write_file` executor understands the `{ text }` shape, so it
        // persists the assembled article text directly.
        content: 'nodes.assemble.output',
      },
    },
  );

  return { id: 'article-workflow', nodes };
}

/** The canonical demo spec: a UI getting-started tutorial, step by step. */
export const UI_TUTORIAL_SPEC: ArticleSpec = {
  topic: 'UI 入门',
  audience: '完全零基础的前端新手',
  sections: ['环境准备', '核心概念', '第一个界面', '样式与布局', '交互与总结'],
};

/** The canonical demo workflow (UI getting-started step-by-step tutorial). */
export const articleWorkflow: WorkflowDefinition = buildArticleWorkflow(UI_TUTORIAL_SPEC);
