# Ideias Grupo Casais

Uma página (`index.html`) e um servidor pequeno (`server/server.mjs`, Node 24, sem dependências) que a serve com uma API e guarda os dados em SQLite.

- **Aberta sozinha** (GitHub Pages, https://flavioterto.github.io/casais-ideias/) é só **demonstração**: tudo fica no navegador de quem a usa e os avisos de demonstração aparecem.
- **Servida pelo servidor** (Coolify), os dados são partilhados: as ideias de todas as mesas chegam ao painel e os avisos desaparecem.

## Como funciona

- Cada mesa tem um QR Code `…/?u=N` (N = 1…10, o número da mesa e do universo).
- Todos os elementos da mesa leem o QR e registam-se (nome + email): ficam participantes da equipa dessa mesa (o mesmo email não se repete na mesma equipa). Só uma pessoa submete a sugestão.
- Painel: `…/admin`. Dois perfis: gestão (`ADMIN_USER` + `ADMIN_PASSWORD`) vê ideias e equipas e muda o estado; super-administrador (`SUPER_USER` + `SUPER_PASSWORD`) também edita e apaga ideias, participantes e equipas. A sessão dura 12 horas (cookie httpOnly).

API: `POST /api/participants`, `POST /api/ideas`, `POST /api/login`, `GET /api/admin/me`, `GET /api/admin/ideas`, `GET /api/admin/teams`, `PATCH /api/admin/ideas/:ref` (estado; edição só super), `DELETE /api/admin/ideas/:ref`, `PATCH|DELETE /api/admin/participants/:id`, `DELETE /api/admin/teams/:mesa` (os três últimos só super). Saúde: `GET /healthz`.

## Pôr no Coolify (passos para o Flávio)

1. **Nova aplicação**: Projects → (projeto) → + New → Public/Private Repository (GitHub App) → `flavioterto/casais-ideias`, ramo `main`.
2. **Build Pack: Dockerfile** (o `Dockerfile` está na raiz). Porta exposta: `3000`.
3. **Variáveis de ambiente**:
   - `ADMIN_USER` = nome de utilizador do painel.
   - `ADMIN_PASSWORD` = palavra-passe do painel (10+ caracteres). Marcar como secreta. Sem ela o painel fica fechado.
   - `SUPER_USER` + `SUPER_PASSWORD` = super-administrador (edita e apaga).
   - (opcional) `COOKIE_SECURE=1` (é o valor por omissão; só se põe `0` para testes em http).
4. **Armazenamento persistente**: Storages → + Add → Volume, destino `/data`. Sem isto os dados perdem-se em cada deploy.
5. **Domínio**: em Domains pôr `https://DOMINIO` (e `https://www.DOMINIO` se quiserem). Lembrar: os Domains só se aplicam com **Redeploy**.
6. **DNS** (no registo do domínio comprado): registo **A** de `@` → `147.79.100.76` (IP do servidor do Coolify; confirmar que é o servidor onde a app fica) e, se houver `www`, **CNAME** `www` → `DOMINIO`. Esperar a propagação; o Coolify emite o certificado HTTPS sozinho.
7. **Deploy** e confirmar: `https://DOMINIO/healthz` devolve `{"ok":true}`; abrir `https://DOMINIO/?u=1`, enviar uma ideia de teste, abrir `https://DOMINIO/admin` noutro aparelho e ver a ideia.
8. **QR Codes finais**: só depois do domínio estar no ar:
   `python ferramentas/gerar-qr.py https://DOMINIO/ ~/Downloads/casais-qr/final`
   (precisa de `pip install segno pillow reportlab zxing-cpp`; o script lê cada QR e confirma o URL).
9. Apagar a ideia de teste: não há botão; pedir para a apagar na base de dados ou começar com o volume vazio.

O healthcheck do Docker usa `http://127.0.0.1:3000/healthz`.

## Testar em local

```
ADMIN_PASSWORD='uma-palavra-passe-longa' COOKIE_SECURE=0 DATA_DIR=./data node server/server.mjs
# ou: ADMIN_PASSWORD='…' COOKIE_SECURE=0 docker compose up --build
```

## Por decidir

- Número de mesas: o código assume 10 (uma por universo).
