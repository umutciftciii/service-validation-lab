import { unviewedOfferRefundNotice } from './formatters';
import { nextStepsNoteText } from './request-next-steps';
import { PROVIDER_REVIEW_WINDOW_DAYS } from './reviews';

/**
 * U-14: the answers on /yardim/musteri and /yardim/hizmet-veren.
 *
 * Every sentence here states a rule the API applies. Two rules are set by an
 * administrator and are passed in, never written down: the unviewed-offer
 * refund window and whether a request is published at once. Features that sit
 * behind a switch the public site cannot read (reviews, reporting a service
 * problem, buying packages) are described by what the reader will see when they
 * are open, not promised.
 */

export type HelpItem = { id: string; q: string; a: string[]; link?: { href: string; label: string } };
export type HelpSection = { id: string; title: string; items: HelpItem[] };
export type HelpPolicy = { refundWindowHours: number; autoPublishEnabled: boolean };

/** The last day a package refund can be asked for (PACKAGE_REFUND_WINDOW_DAYS in the API). */
export const PACKAGE_REFUND_DAYS = 14;

export function customerHelpSections({ autoPublishEnabled }: HelpPolicy): HelpSection[] {
  return [
    {
      id: 'talep',
      title: 'Talep oluşturma',
      items: [
        {
          id: 'ucret',
          q: 'Talep oluşturmak ücretli mi?',
          a: [
            'Hayır. Talep oluşturmak, teklifleri görmek ve teklif kabul etmek müşteriler için ücretsizdir. Teklif kredisini yalnız hizmet verenler kullanır.',
            'İşin ücretini hizmet verenle aranızda konuşur ve doğrudan ona ödersiniz. TakTick bu ödemeye aracılık etmez.',
          ],
        },
        {
          id: 'uyelik',
          q: 'Üye olmadan talep oluşturabilir miyim?',
          a: [
            'Evet. Talebi gönderirken ad soyad, telefon ve e-posta istenir. Adınıza bir hesap açılır ve e-postanıza etkinleştirme bağlantısı gönderilir.',
            'Bağlantı 72 saat geçerlidir. Teklifleri görmek ve kabul etmek için hesabınızı etkinleştirip giriş yapmanız gerekir.',
          ],
        },
        {
          id: 'yayin',
          q: 'Talebimi gönderdikten sonra ne olur?',
          a: [
            nextStepsNoteText(autoPublishEnabled),
            'Süre dolduğunda talep kapanır ve yeni teklif alamaz. İhtiyacınız sürüyorsa yeni bir talep oluşturabilirsiniz.',
          ],
          link: { href: '/categories', label: 'Kategorilere bakın' },
        },
        {
          id: 'telefon',
          q: 'Telefonuma gelen kod ne için?',
          a: [
            'Numaranın size ait olduğunu doğrular. Kod 6 hanelidir ve 5 dakika geçerlidir. Süresi dolarsa yeni kod isteyebilirsiniz.',
            'Kodu kimseyle paylaşmayın.',
          ],
        },
      ],
    },
    {
      id: 'teklif',
      title: 'Teklifler ve iletişim bilgileri',
      items: [
        {
          id: 'gizlilik',
          q: 'Telefonumu ve adresimi kimler görür?',
          a: [
            'Teklif aşamasında hiç kimse. Hizmet verenler yalnız işin ayrıntılarını ve ilinizi, ilçenizi, mahallenizi görür.',
            'Bir teklifi kabul ettiğinizde adınız, telefonunuz, e-postanız ve adres notunuz yalnız seçtiğiniz hizmet verenle paylaşılır. Siz de onun iletişim bilgilerini görürsünüz.',
          ],
          link: { href: '/sozlesmeler/iletisim-paylasimi', label: 'İletişim paylaşımı metnini okuyun' },
        },
        {
          id: 'kabul',
          q: 'Bir teklifi kabul edersem diğerleri ne olur?',
          a: [
            'Bekleyen diğer teklifler kapanır ve o hizmet verenlere haber verilir. Kabul geri alınamaz; karar vermeden önce teklifleri karşılaştırın.',
            'Bir teklifi reddetmek yalnız o teklifi kapatır, talebiniz diğer tekliflere açık kalır.',
          ],
        },
        {
          id: 'mesaj',
          q: 'Hizmet verenle nasıl mesajlaşırım?',
          a: [
            'Mesajlaşma, teklifi kabul ettiğinizde yalnız siz ve seçtiğiniz hizmet veren arasında açılır. Daha önce mesaj gönderilemez.',
            'İş tamamlandığında ya da eşleşme kapandığında konuşma okunabilir kalır, yeni mesaj yazılamaz.',
          ],
        },
        {
          id: 'iptal',
          q: 'Talebimi iptal edebilir miyim?',
          a: [
            'Bir teklifi kabul edene kadar iptal edebilirsiniz. İptal edilen talep yeniden açılmaz.',
            'Teklif kabul ettiyseniz talebi kendiniz iptal edemezsiniz. Hizmet verenle görüşün; çözülmezse destek ekibimize yazın.',
          ],
        },
      ],
    },
    {
      id: 'sonrasi',
      title: 'İş bittikten sonra ve hesabınız',
      items: [
        {
          id: 'tamamlama',
          q: 'İşin bittiğini nasıl bildiririm?',
          a: [
            'Eşleşen talebinizin sayfasında işi tamamlandı olarak işaretleyin. Bunu yalnız siz yapabilirsiniz.',
            'İşaretledikten sonra hizmet verenin iletişim bilgileri gösterilmez. Gerekiyorsa önce not alın.',
          ],
        },
        {
          id: 'degerlendirme',
          q: 'Hizmet vereni değerlendirebilir miyim?',
          a: [
            `Değerlendirme açıksa tamamlanan işin sayfasında puan alanı görünür. Her iş için bir kez, tamamlandıktan sonraki ${PROVIDER_REVIEW_WINDOW_DAYS} gün içinde değerlendirebilirsiniz.`,
            'Gönderilen değerlendirme sonradan değiştirilemez.',
          ],
        },
        {
          id: 'sorun',
          q: 'Hizmet veren gelmedi ya da işi bitirmedi. Ne yapmalıyım?',
          a: [
            'Eşleşen talebinizin sayfasında sorun bildirme seçeneği görünüyorsa oradan bildirin. Görünmüyorsa destek talebi açın ve talep numaranızı yazın.',
          ],
          link: { href: '/destek/yeni', label: 'Destek talebi açın' },
        },
        {
          id: 'sifre',
          q: 'Şifremi unuttum ya da giriş yapamıyorum.',
          a: [
            'Giriş sayfasındaki "Şifremi unuttum" adımını kullanın. Gelen bağlantı 30 dakika geçerlidir. E-posta gelmezse istenmeyen klasörüne de bakın.',
            'Yine giriş yapamıyorsanız iletişim formundan yazabilirsiniz; giriş gerekmez.',
          ],
          link: { href: '/iletisim', label: 'Bize yazın' },
        },
      ],
    },
  ];
}

export function providerHelpSections({ refundWindowHours }: HelpPolicy): HelpSection[] {
  return [
    {
      id: 'basvuru',
      title: 'Başvuru ve onay',
      items: [
        {
          id: 'nasil',
          q: 'Hizmet veren olarak nasıl başvururum?',
          a: [
            'İşletme ve iletişim bilgilerinizi, verdiğiniz hizmetleri ve çalıştığınız bölgeleri girin. İlçe seçmezseniz ilin tamamı, mahalle seçmezseniz ilçenin tamamı kapsanır.',
            'Ekibimiz başvurunuzu inceler ve sonucu e-postayla bildirir. Teklif vermek için başvurunuzun onaylanması gerekir.',
          ],
          link: { href: '/providers/register', label: 'Başvuru yapın' },
        },
        {
          id: 'red',
          q: 'Başvurum reddedildi. Yeniden başvurabilir miyim?',
          a: ['Evet. Panelinizde ret nedeni yazar. Bilgilerinizi düzeltip başvurunuzu yeniden incelemeye gönderebilirsiniz.'],
          link: { href: '/providers/me', label: 'Panelinizi açın' },
        },
        {
          id: 'aski',
          q: 'Hesabım askıya alındı. Ne olur?',
          a: [
            'Yeni talepleri göremez ve teklif veremezsiniz; bekleyen teklifleriniz müşterilere gösterilmez. Kabul edilmiş işleriniz ve mesajlarınız sürer.',
            'Nedenini öğrenmek için destek ekibimize yazın.',
          ],
          link: { href: '/destek/yeni', label: 'Destek talebi açın' },
        },
      ],
    },
    {
      id: 'teklif',
      title: 'Talepler ve teklif verme',
      items: [
        {
          id: 'hangi',
          q: 'Hangi talepleri görürüm?',
          a: [
            'Hizmet verdiğiniz kategoride ve bölgenizde olan, teklife açık talepleri görürsünüz. Uzaktan verilen hizmetlerde bölge aranmaz.',
            'Size uygun yeni bir talep yayına alındığında e-posta gönderilir.',
          ],
        },
        {
          id: 'bedel',
          q: 'Teklif vermek kaç kredi?',
          a: [
            'Bedel kategoriye göre değişir ve teklifi göndermeden önce talep sayfasında yazar. Aktif bir dönem paketiniz varsa teklif önce paketteki hakkınızdan karşılanır.',
            'Her talebe bir teklif verebilirsiniz. Geri çektiğiniz teklifin yerine aynı talebe yenisini gönderemezsiniz.',
          ],
        },
        {
          id: 'iletisim',
          q: 'Müşterinin telefonunu ne zaman görürüm?',
          a: [
            'Teklifiniz kabul edildiğinde. O ana kadar ad, telefon, e-posta ve açık adres gösterilmez; mesajlaşma da kabulden sonra açılır.',
            'Müşteri işi tamamlandı olarak işaretlediğinde iletişim bilgileri kapanır.',
          ],
        },
      ],
    },
    {
      id: 'kredi',
      title: 'Kredi ve iade',
      items: [
        {
          id: 'gorulmeyen',
          q: 'Teklifim görülmezse kredim geri gelir mi?',
          a: [
            `${unviewedOfferRefundNotice(refundWindowHours)} Süre, teklifi gönderdiğiniz anda geçerli olan süredir; kredi, süre dolduktan sonraki ilk kontrolde hesabınıza geçer.`,
            'Bu kural yalnız krediyle verilen teklifler içindir. Dönem paketinizdeki hakla verdiğiniz teklifler için iade yapılmaz.',
          ],
        },
        {
          id: 'goruldu',
          q: 'Teklif ne zaman görüldü sayılır?',
          a: [
            'Müşteri teklifin ayrıntısını açtığında, teklif kartı ekranında göründüğünde ya da teklif hakkında karar verdiğinde. Görülen ve reddedilen teklifin kredisi iade edilmez.',
          ],
        },
        {
          id: 'iptal',
          q: 'Müşteri talebi iptal ederse ne olur?',
          a: [
            'O sırada bekleyen ya da reddedilmiş teklifinizin kredisi, görülmüş olsa bile iade edilir.',
            'Teklifi kendiniz geri çektiyseniz kredi hemen geri gelmez; yalnız yukarıdaki görülmeme kuralı uygulanır.',
          ],
        },
        {
          id: 'iadeden-sonra',
          q: 'Kredisi iade edilen teklifim yine de kabul edilebilir mi?',
          a: [
            'Evet. Talep hâlâ açıksa müşteri teklifinizi kabul edebilir. Kabul anında aynı kredi yeniden düşer; bakiyeniz yetmiyorsa kabul tamamlanmaz.',
          ],
        },
        {
          id: 'gecerlilik',
          q: 'Kredilerin süresi dolar mı?',
          a: [
            'Satın aldığınız kredilerin süresi dolmaz. Kampanyayla verilen kredilerin son kullanma tarihi kredi sayfanızda yazar.',
            'Dönem paketleri ödemeden itibaren 30 gün geçerlidir; kullanılmayan haklar sonraki döneme aktarılmaz.',
          ],
        },
        {
          id: 'paket-iade',
          q: 'Satın aldığım kredi paketini iade edebilir miyim?',
          a: [
            `İade talebi açıksa, ödemeden sonraki ${PACKAGE_REFUND_DAYS} gün içinde ve o ödemeden sonra hiç kredi kullanmadıysanız tek seferlik kredi paketiniz için talep oluşturabilirsiniz. Dönem ve vitrin paketleri kapsam dışıdır.`,
            'Her talebi ekibimiz inceler; iade kendiliğinden yapılmaz.',
          ],
        },
      ],
    },
    {
      id: 'vitrin',
      title: 'Vitrin',
      items: [
        {
          id: 'nedir',
          q: 'Vitrin nedir?',
          a: [
            'Hizmetinizin ana sayfada ve vitrin sayfasında belirli bir süre gösterildiği ücretli karttır. Kart yayına girmeden önce ekibimiz içeriğini inceler.',
            'Müşteri karttan talep gönderdiğinde bu talep yalnız size gelir. Söz verdiğiniz sürede yanıtlamazsanız müşteri talebini başka hizmet verenlere açabilir.',
          ],
          link: { href: '/vitrin', label: 'Vitrini görün' },
        },
      ],
    },
  ];
}
