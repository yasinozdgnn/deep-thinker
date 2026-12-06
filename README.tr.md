# Deep Thinker

Otonom bir terminal kodlama ajanı: çok ajanlı swarm hattı, gerçek statik güvenlik tarayıcısı
ve açıkça yazılmış bir güvenlik modeli. Node.js 18+, derleme adımı yok.

```bash
git clone https://github.com/yasinozdgnn/deep-thinker.git
cd deep-thinker && npm install
node bin/cli.js "bu proje ne yapıyor açıkla"
```

Tam dokümantasyon İngilizce: **[README.md](README.md)**. Bu dosya sadece hızlı bir özet.

---

## Ne işe yarar

Kod planlayan, yazan ve denetleyen bir terminal ajanı. 91 araç, bir swarm hattı
(mimar → görev bölücü → kodlayıcı → QA), proje içi yerel arama indeksi ve statik güvenlik
tarayıcısı içerir. OpenCode Go, OpenCode Zen, OpenRouter veya Gemini ile çalışır.

## Kurulum

```bash
npm install
npm link                                  # isteğe bağlı: deep-think komutu

deep-think config set GO_API_KEY=<anahtar>
deep-think config set provider=go
deep-think status
```

İlk çalıştırmada `.env` otomatik oluşur. Anahtarlar `OPENCODE_GO_API_KEY` gibi platform
takma adlarıyla da tanınır; `your_key_here` gibi yer tutucular asla gerçek anahtar sayılmaz.

## Kullanım

```bash
deep-think                                        # etkileşimli mod
deep-think "kullanıcılar için REST endpoint yaz"  # tek seferlik görev
deep-think --provider zen --model mimo-v2.5-free "bu repoyu özetle"
deep-think status | models | config list
```

## Güvenlik modeli (özet)

- **Kabuk yok.** Komutlar `spawn(bin, argv, {shell:false})` ile çalışır; `;`, `&&`, `|`,
  backtick ve `$(...)` sadece düz karakterdir.
- **Binary allow-list.** `sudo`, `systemctl`, `chmod` sınıfı komutlar için
  `DEEP_THINKER_ALLOW_DESTRUCTIVE=1` gerekir. Kabuk yorumlayıcıları tamamen bloklu.
- **Yol hapsi.** Her dosya yolu çözümlenir ve çalışma alanı kökünün içinde kaldığı
  kanıtlanır — symlink dahil.
- **Sandbox bir hapishane değildir.** Süreç grubunu öldürür, ortam sızdırmaz, çıktıyı
  sınırlar; ama dosya sistemi/network izolasyonu sağlamaz. Bunu test doğrular.

## Test

```bash
npm test              # 101 test, ~4 sn, API anahtarı gerekmez
npm run test:parity   # araç şeması ↔ handler eşleşmesi
npm run test:memory   # bellek/öğrenme/watcher/proxy öz-testi
```

## Dürüst sınırlar

- Arama **TF-IDF** tabanlıdır (kelime örtüşmesi + kosinüs benzerliği); nöral embedding
  yoktur. Ortak kelime içermeyen bir paraphrase eşleşmez. Tercih bilinçli: sıfır maliyet,
  sıfır ağ, tamamen offline.
- Güvenlik tarayıcısı **sezgiseldir**: desen bulur, kanıt bulmaz. "Temiz" sonuç
  "hiçbir desen eşleşmedi" demektir; iş mantığı veya yetkilendirme hatalarını göremez.
- Üretilen Docker/Terraform/K8s dosyaları **çalıştırılmaz**; gerçek proje durumundan
  üretilir ve bu açıkça yazılır.
- QA döngüsü **en fazla 2** tekrar denetim yapar.

## Lisans

MIT.
