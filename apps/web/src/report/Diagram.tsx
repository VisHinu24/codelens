import { useEffect, useId, useState } from 'react';

/** Project names end up in these diagrams, so Mermaid runs strict and its SVG is sanitised. */
async function renderDiagram(id: string, source: string, dark: boolean) {
  const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([
    import('mermaid'),
    import('dompurify'),
  ]);
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    theme: 'base',
    fontFamily: 'Geist Variable, system-ui, sans-serif',
    themeVariables: {
      background: 'transparent',
      primaryColor: dark ? '#212123' : '#ebebe9',
      primaryTextColor: dark ? '#ffffff' : '#0b0b0c',
      primaryBorderColor: dark ? '#55555a' : '#8c8c91',
      lineColor: dark ? '#929298' : '#66666c',
      secondaryColor: dark ? '#141415' : '#f6f6f5',
      tertiaryColor: dark ? '#141415' : '#f6f6f5',
      clusterBkg: dark ? '#141415' : '#f6f6f5',
      clusterBorder: dark ? '#3a3a3e' : '#c9c9c6',
      mainBkg: dark ? '#212123' : '#ebebe9',
      nodeBorder: dark ? '#55555a' : '#8c8c91',
      textColor: dark ? '#ffffff' : '#0b0b0c',
      // ER entity rows default to light greys that clash with the dark theme.
      attributeBackgroundColorOdd: dark ? '#141415' : '#ffffff',
      attributeBackgroundColorEven: dark ? '#1b1b1d' : '#f6f6f5',
      edgeLabelBackground: dark ? '#141415' : '#f6f6f5',
    },
  });
  const { svg } = await mermaid.render(id, source);
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
}

function useDarkTheme() {
  const read = () => document.documentElement.dataset.theme !== 'light';
  const [dark, setDark] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(read()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);
  return dark;
}

export function Diagram({ source, label }: { source: string; label: string }) {
  const reactId = useId();
  const dark = useDarkTheme();
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setFailed(false);
    renderDiagram(`diagram-${reactId.replace(/[^a-zA-Z0-9]/g, '')}`, source, dark)
      .then((out) => live && setSvg(out))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [source, dark, reactId]);

  if (failed) {
    return (
      <pre className="overflow-x-auto rounded-lg bg-raised p-3 font-mono text-xs text-fg-2">
        {source}
      </pre>
    );
  }
  if (!svg) return <p className="text-[13px] text-fg-3">Drawing diagram</p>;
  return (
    <div
      role="img"
      aria-label={label}
      className="overflow-x-auto [&>svg]:mx-auto [&>svg]:h-auto [&>svg]:max-w-full"
      // Sanitised by DOMPurify above.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
