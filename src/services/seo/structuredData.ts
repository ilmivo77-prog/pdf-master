import type {ReactNode} from 'react';

export interface FaqStructuredDataItem {
  title: string;
  content: ReactNode;
}

/**
 * Builds FAQPage JSON-LD from the exact accordion data rendered on the page.
 * Accordion answers are plain strings for live tools; non-string nodes are
 * omitted from the JSON-LD rather than serialized as React markup.
 */
export function buildFaqPageStructuredData(
  items: ReadonlyArray<FaqStructuredDataItem>
): Record<string, unknown> | null {
  if (items.length === 0) {
    return null;
  }

  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.title,
      acceptedAnswer: {
        '@type': 'Answer',
        text: typeof item.content === 'string' ? item.content : '',
      },
    })),
  };
}
