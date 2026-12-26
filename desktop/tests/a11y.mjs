// Opt-in acceptance check for the same native windows as the smoke tests.
// These helpers and axe-core are test-only. Nothing is injected in production.
let report;
export function startAudit() { report = []; return report; }

export async function checkAccessibility(page, name) {
  if (!report) return;
  if (!await page.evaluate(() => typeof window.axe?.run === 'function')) {
    const { default: axe } = await import('axe-core');
    await page.evaluate(axe.source);
  }
  const result = await page.evaluate(async () => {
    await document.fonts.ready;
    // A contrast sample taken mid-theme transition measures a transient color.
    const transitions = document.getAnimations().filter(animation =>
      animation instanceof CSSTransition && animation.playState === 'running');
    await Promise.allSettled(transitions.map(animation => animation.finished));
    const results = await window.axe.run(document, {
      // Local styles are already loaded. Fetching them again conflicts with
      // the offline renderer's connect-src policy.
      preload: false,
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      resultTypes: ['violations', 'incomplete'],
    });
    return {
      engine: results.testEngine.version,
      passed: results.passes.length,
      manual: results.incomplete.map(rule => rule.id),
      violations: results.violations.map(rule => ({
        rule: rule.id, impact: rule.impact, nodes: rule.nodes.map(node => ({
          selector: node.target, reason: node.failureSummary,
        })),
      })),
    };
  });
  report.push({ name, ...result });
  console.log('Accessibility', name, result.violations.length, 'violations');
}
