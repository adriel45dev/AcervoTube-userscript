# AcervoTube · userscript

Salve vídeos e áudios do YouTube direto do navegador, com um script do
[Tampermonkey](https://www.tampermonkey.net/). Não usa serviços externos: o arquivo é montado
no seu navegador a partir dos dados que o próprio player do YouTube recebe.

É a versão para navegador do [AcervoTube](https://github.com/adriel45dev/AcervoTube), o app desktop.

## Instalação

1. Instale a extensão [Tampermonkey](https://www.tampermonkey.net/).
   No Chrome e no Edge, ative também "Permitir scripts de usuário" nos detalhes da extensão
   (ou o "Modo do desenvolvedor" em `chrome://extensions`, nas versões mais antigas).
2. Abra o [script bruto](https://raw.githubusercontent.com/adriel45dev/AcervoTube-userscript/main/acervotube.user.js)
   e confirme a instalação. O Tampermonkey passa a buscar atualizações neste repositório.
3. Abra um vídeo no YouTube e clique no botão **Salvar**, no canto inferior direito.

### No celular (m.youtube.com)

O mesmo script funciona no site móvel e mostra lá uma interface feita para toque.

1. No Firefox para Android, instale o [Tampermonkey](https://addons.mozilla.org/android/addon/tampermonkey/).
2. Abra o [script bruto](https://raw.githubusercontent.com/adriel45dev/AcervoTube-userscript/main/acervotube.user.js)
   e confirme a instalação.
3. Abra um vídeo em m.youtube.com e toque no botão vermelho, acima da barra inferior.
4. Quando a gravação terminar, toque em **Baixar** e escolha onde salvar.

O celular não inicia downloads sozinho, sem um toque, por isso o arquivo pronto aparece como um
botão. A qualidade padrão no celular é 720p, para poupar memória.

## Uso

No painel, escolha o formato e a qualidade e clique em **Salvar vídeo** ou **Só o áudio**.
O vídeo é recarregado do início e toca a 16×, sem som, enquanto é gravado. Um vídeo de 4 minutos
fica pronto em cerca de 20 segundos. Mantenha a aba aberta até terminar.

| Formato | Resultado |
|---|---|
| MP4 · H.264 + AAC (padrão) | Um `.mp4` até 1080p, que toca em qualquer lugar |
| MP4 · AV1 + AAC | Um `.mp4` em resolução maior (até 4K), mais leve |
| Padrão do YouTube | VP9/Opus em dois arquivos separados (vídeo e áudio) |

"Só o áudio" gera um `.m4a` (AAC).

### Playlists

Abra um vídeo de uma playlist (endereço com `&list=`). O painel mostra a seção **Playlist** com o
número de vídeos e os botões **Salvar playlist** e **Playlist só áudio**. Os vídeos são gravados um
por vez, no formato e na qualidade escolhidos:

- **No computador**, cada vídeo é baixado assim que fica pronto. Na primeira vez o navegador pode
  pedir permissão para baixar vários arquivos deste site.
- **No celular**, depois de cada vídeo aparece o botão **Baixar e continuar**: o toque salva o
  arquivo e passa para o próximo.

Vídeos privados ou indisponíveis são pulados e listados no fim. **Cancelar** interrompe a playlist.

## Como funciona

1. **Interceptação:** o player do YouTube entrega vídeo e áudio ao navegador em pedaços, por
   `SourceBuffer.appendBuffer` (Media Source Extensions). O script intercepta essa chamada e
   guarda uma cópia de cada pedaço.
2. **Codecs:** para juntar vídeo e áudio sem FFmpeg, os dois precisam chegar em MP4. O script
   esconde do player os codecs que não cabem num MP4 (VP9 e Opus), respondendo "não suportado" em
   `MediaSource.isTypeSupported`, `canPlayType` e `mediaCapabilities`.
3. **Reparo:** o player pode reenviar pedaços ou recomeçar do início. Os fragmentos são indexados
   pelo próprio carimbo de tempo, e os duplicados são descartados (MP4 e WebM).
4. **Junção:** os dois MP4 fragmentados viram um só. O cabeçalho é reescrito com duas faixas e os
   fragmentos são intercalados por tempo, em JavaScript puro, sem recodificar.
5. **MP4 comum:** o resultado é convertido de MP4 fragmentado (o formato de streaming, sem índice)
   para um MP4 progressivo, com a tabela de amostras completa e o cabeçalho no início. Assim o
   arquivo toca e avança sem travar em qualquer player ou editor de vídeo.

O núcleo de reparo e junção (`AcervoCore`) não depende do DOM e pode ser usado no Node:

```js
const Core = require('./acervotube.user.js');
const mp4 = Core.flatten(Core.muxMp4(Core.repair(videoBytes), Core.repair(audioBytes)));
```

## Pontos de atenção

- **O formato escolhido também vale enquanto você assiste.** No modo H.264, por exemplo, o
  YouTube fica limitado a 1080p. Para voltar ao normal, escolha "Padrão do YouTube" no painel
  ou desative o script.
- **Memória:** o arquivo é montado na memória do navegador. Vídeos muito longos em alta
  resolução usam bastante RAM.
- **Login:** o script roda na sua sessão do navegador. Vídeos que exigem login funcionam se você
  estiver logado no YouTube.
- Transmissões ao vivo não são suportadas.
