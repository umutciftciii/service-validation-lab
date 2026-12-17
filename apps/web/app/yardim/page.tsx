import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Yardım · TakTick',
  description: 'Müşteriler ve hizmet verenler için sık sorulan sorular.',
  robots: { index: false, follow: true },
};

export default function HelpIndexPage() {
  return (
    <main id="icerik" className="lp-container help-page">
      <p className="kicker">Yardım</p>
      <h1>Size nasıl yardımcı olalım?</h1>
      <div className="help-choices">
        <Link className="help-choice" href="/yardim/musteri">
          <strong>Hizmet almak istiyorum</strong>
          <span>Talep oluşturma, teklifler, iletişim bilgileri, iptal ve hesap.</span>
        </Link>
        <Link className="help-choice" href="/yardim/hizmet-veren">
          <strong>Hizmet veriyorum</strong>
          <span>Başvuru, teklif verme, kredi, iade kuralları ve vitrin.</span>
        </Link>
      </div>
      <p className="help-foot">
        Sorunuzun yanıtı burada yoksa <Link href="/iletisim">bize yazın</Link>. Giriş yapmanız gerekmez.
      </p>
    </main>
  );
}
