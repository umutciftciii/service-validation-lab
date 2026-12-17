import Link from 'next/link';
import type { HelpSection } from '../../lib/help-content';

/**
 * One help page: a short table of contents and the answers under it.
 *
 * Native `<details>`, like the landing FAQ, so a page that is read before its
 * scripts arrive still opens and closes. Each question has its own id, so a
 * support reply can link to the exact answer.
 */
export function HelpArticle({
  title,
  lead,
  sections,
  other,
}: {
  title: string;
  lead: string;
  sections: HelpSection[];
  other: { href: string; label: string };
}) {
  return (
    <main id="icerik" className="lp-container help-page">
      <p className="kicker">
        <Link href="/yardim">Yardım</Link>
      </p>
      <h1>{title}</h1>
      <p className="help-lead">{lead}</p>

      <nav className="help-toc" aria-label="Bu sayfadaki başlıklar">
        {sections.map((section) => (
          <a key={section.id} href={`#${section.id}`}>
            {section.title}
          </a>
        ))}
      </nav>

      {sections.map((section) => (
        <section className="help-section" key={section.id} id={section.id} aria-labelledby={`${section.id}-baslik`}>
          <h2 id={`${section.id}-baslik`}>{section.title}</h2>
          {section.items.map((item) => (
            <details className="lp-faq-item" key={item.id} id={`${section.id}-${item.id}`}>
              <summary>
                <span>{item.q}</span>
              </summary>
              <div className="lp-faq-a">
                {item.a.map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
                {item.link ? (
                  <p>
                    <Link href={item.link.href}>{item.link.label}</Link>
                  </p>
                ) : null}
              </div>
            </details>
          ))}
        </section>
      ))}

      <p className="help-foot">
        Aradığınızı bulamadınız mı? <Link href="/iletisim">Bize yazın</Link>; giriş yapmanız gerekmez. Ayrıca{' '}
        <Link href={other.href}>{other.label}</Link> sayfasına bakabilirsiniz.
      </p>
    </main>
  );
}
