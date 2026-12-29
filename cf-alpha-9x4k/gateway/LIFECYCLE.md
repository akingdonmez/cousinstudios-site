# Dünya ve kayıt hazırlığı

`/healthz` yalnız ağ geçidinin yanıt verdiğini gösterir. Eski süreç kayıt kilidini bırakırken yeni süreç bu kontrole yanıt verebilir.

- Oturum açmış oyuncunun giriş, dosya ve WebSocket isteklerinde yerel oyun portu yeniden sınanır. TCP bağlantısı oyunun iç durumunu doğrulamaz. Port kapalıysa giriş ekranı üç saniyede bir yeniden dener. Dosya ve WebSocket istekleri 503 alır. Art arda on başarısız periyodik kontrol yaklaşık 30 saniyede kontrollü kapanışı başlatır.
- On saniyelik kayıt turunda üç tarama sonuçsuz kalırsa 150 ms sonra bir grup daha denenir. Değişen içerik için iki ardışık tarama eşleşmelidir. Üç sonuçsuz turdan sonra yeni girişler bekler. Yazar kilidi korunur ve tarama sürer. Tutarlılık doğrulanıp varsa değişiklik kaydedilince girişler açılır.
- Altı sonuçsuz turdan sonra ağ geçidi oyunu durdurur ve kilidi bırakmadan son kaydı dener. Son taramalar da uyuşmazsa kapanış hata bildirir ve önceki sağlam arşiv kalır. Kilit kaybında bekleme süresi uygulanmaz.

Yerel testler için `node --test gateway.test.cjs storage.test.cjs` çalıştırılır. Testler geçici dosyalar, sahte veritabanı ve yerel portlar kullanır.

## Geri yükleme ve geri dönüş

1. Yazıcıyı durdurup son başarılı kaydı ve önceki sürümü koru. Hesap verileri ayrı tutuluyorsa aynı zamana ait hesap yedeğini de ayır.
2. Önce boş ve izole bir hedefte doğrulanmış kopyayı aç. Oyun kaydı, sahiplik, yedekler ve dönem arşivini karşılaştır. Değişiklik yapmadan tekrar açıldığında yeni kayıt yazılmamalı.
3. Kesintide önceki dosyaları sakla. Kayıt satırı eksikse yerel dosyalar ilk kayıt olarak alınmaz. Boş hedef ile boş kaynak yalnız yeni kurulumda kullanılmalı. Eski biçimde geçerli kayıtlar okunabilir.
4. Kontrol başarısızsa yeni yazıcıyı durdur. Önceki sürüm ve eşleşen yedekleri temiz bir hedefte doğrula. Yalnız tek yazıcıyla devam et. Arşiv çakışmasında iki kopyayı da koru.

### 29 Aralık iki kişilik geçişi

`recovery.cjs` yalnız bu geçişteki iki kaynak sürümüne uygulanır. Başka bir kaynak için kendiliğinden yedek üretmez. İlk aşamada mevcut oyun korunur. İkinci aşamada şifreli çift birlikte değişir. HTTP açılmadan önce ve eski yazıcıdan kilit alındığında, Unity başlamadan önce ayrı kontroller çalışır.

Her aşamanın ilk başarılı kontrolü `chibi_recovery` şemasındaki `duo_20261229_{gateway|pair}_{before|locked}` tablosuna tek uygulama tablosunun yapısını ve tüm satırını kopyalar. Aynı adın `_files` eki tüm kayıt ağacının sıkıştırılmış kopyasıdır. Bunlar aynı PostgreSQL örneğindedir. Hizmet dışı felaket yedeği veya veritabanı süresi dolmadan yapılacak taşıma için yeterli değildir.

Geçici tabloya ve boş, özel dizine geri yükleme, bayt karşılaştırması, dönem ve sahiplik kontrolleri başarılı olmadan geçiş yapılmaz. Yeniden başlatma ilk kopyaların üzerine yazmaz. Geri dönüş için yazıcıyı durdurup en son veriyi ayrıca koru. Önceki pakete dönmek kayıtları geri sarmaz. Gerektiğinde aynı noktadan alınmış iki kopyayı ayrı ortamda doğrula. Canlı tabloya otomatik geri yükleme yoktur.

Asıl tablo `public.chibi_profile_snapshot` kilit devrindeki haliyle saklanır. Ağ geçidi kilidi aldıktan sonra son kaydı yeniden okur ve yalnız bir kez `chibi_duo.chibi_profile_snapshot` kopyasını kurar. Eski ana karakter dosyasının yalnız dönem alanı kopyada 1 olur. Yedeklerin, diğer kayıtların ve diyarın içeriği değişmez. Eşit çevrimdışı parseller geçerlidir. Birlikte girişte ilk oyuncu yerinde kalır, ikinci oyuncunun yeni parselini ve konumunu oyun belirler.

Yeni ilerleme yalnız `chibi_duo` içinde yazılır. İkinci aşamanın yedekleri bu kopyayı kapsar. Yeni sunucu sürümleri aynı şemayı kullanmalı. Geçişten önceki geçidi doğrudan açmak eski kaydı yeniden yazabilir. Uygulama geri dönüşünde kopyayı bilen geçit ve uyumlu çifti birlikte kullan. Yeni ilerlemeyi ayrıca doğrulamadan eski tabloyu etkinleştirme.

### Çevrimdışı kapasite kontrolü

Yalnız yazımı durdurulmuş, izole bir test kopyasında `node storage.cjs --check-offline "<mutlak dizin yolu>"` çalıştır. Kayıt alt dizinlerinin doğrudan bulunduğu kökü ver. Araç dosya oluşturmaz ve bağlantı açmaz. İlk sayı aynı zamanda çıkış kodudur.

| Kod | Anlamı |
| --- | --- |
| 0 | Kararlı kayıtlar sınıra sığıyor. |
| 1 | Hedef tamamen boş. Bu sonuç yedek yerine geçmez. |
| 2 | Dizin veya veri geçersiz, okunamıyor ya da dolu dizinde tanınan kayıt yok. |
| 3 | Bir kapasite sınırı aşıldı. İlk hedefi koru ve doğrulanmış yedeği ayrı, boş hedefte dene. |
| 4 | Taramalar tutarsız. Yazımı durdurup yeniden dene. |

0 ve 1 için sonraki üç sayı sırasıyla tanınan dosya adedi, toplam ham bayt ve toplam bayt sınırıdır. Kod 0, yedeğin sağlamlığını veya kullanılabilir disk alanını doğrulamaz. Amaç boyut ve tutarlılık kontrolüdür. Sınır aşımında dosya silme, kaydı kesme veya sınırı artırma.

Yerel prova için `node --test --test-name-pattern="cold restore|offline capacity" storage.test.cjs` çalıştırılır.

## Dosya aktarımı

Oyun dosyaları için GET ve HEAD aynı sıkıştırma tercihini izler. Gzip kapalıysa düz içerik, iki biçim de reddedilmişse dosya açılmadan 406 döner. Eşzamanlı istekler aynı dosyanın açılmasını paylaşabilir. Sonuç önbelleğe alınmaz. Yerel kontrol için `node --test --test-name-pattern="asset encoding" gateway.test.cjs` çalıştırılır.

## Bekleme ekranı

Üç saniyelik otomatik deneme, düğme veya bağlantı odaklandığında, sekme gizlendiğinde ve bağlantı kesildiğinde duraklar. Çıkış gönderilince bekleyen deneme iptal edilir. JavaScript kapalıysa “Tekrar dene” bağlantısı çalışır. Yerel kontrol için `node --test --test-name-pattern="waiting navigation" gateway.test.cjs` çalıştırılır.
