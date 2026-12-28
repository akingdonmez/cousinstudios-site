# Dünya ve kayıt hazırlığı

`/healthz` yalnız ağ geçidinin yanıt verdiğini gösterir. Eski süreç kayıt kilidini bırakırken yeni süreç bu kontrole yanıt verebilir.

- Oturum açmış oyuncunun giriş, dosya ve WebSocket isteklerinde yerel oyun portu yeniden sınanır. TCP bağlantısı oyunun iç durumunu doğrulamaz. Port kapalıysa giriş ekranı üç saniyede bir yeniden dener. Dosya ve WebSocket istekleri 503 alır. Art arda on başarısız periyodik kontrol yaklaşık 30 saniyede kontrollü kapanışı başlatır.
- On saniyelik kayıt turunda üç tarama sonuçsuz kalırsa 150 ms sonra bir grup daha denenir. Değişen içerik için iki ardışık tarama eşleşmelidir. Üç sonuçsuz turdan sonra yeni girişler bekler. Yazar kilidi korunur ve tarama sürer. Tutarlılık doğrulanıp varsa değişiklik kaydedilince girişler açılır.
- Altı sonuçsuz turdan sonra ağ geçidi oyunu durdurur ve kilidi bırakmadan son kaydı dener. Son taramalar da uyuşmazsa kapanış hata bildirir ve önceki sağlam arşiv kalır. Kilit kaybında bekleme süresi uygulanmaz.

Yerel testler için `node --test gateway.test.cjs storage.test.cjs` çalıştırılır. Testler geçici dosyalar, sahte veritabanı ve yerel portlar kullanır.
