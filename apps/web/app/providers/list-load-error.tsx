/**
 * A list that could not be read (H-11) — never the empty state, which tells a
 * business there is nothing for it. A plain link, so the retry is a real reload.
 */
export function ListLoadError({ what, retryHref, testId }: { what: string; retryHref: string; testId: string }) {
  return (
    <div className="pdash-empty" role="status" data-testid={testId}>
      <h3>{what} yüklenemedi</h3>
      <p>Bu, listenin boş olduğu anlamına gelmez; şu anda okunamıyor.</p>
      <a className="pdash-btn pdash-btn-secondary" href={retryHref}>
        Yeniden dene
      </a>
    </div>
  );
}
