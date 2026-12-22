"""QR Codes das mesas (um por equipa, ?u=1…10) com o número da mesa ao lado.

Uso (precisa de: pip install segno pillow reportlab zxing-cpp):
    python ferramentas/gerar-qr.py https://DOMINIO/ ~/Downloads/casais-qr
    python ferramentas/gerar-qr.py https://DOMINIO/ ~/Downloads/casais-qr/grupos --grupos   (só as mesas extra 1.1 e 2.2, um PDF cada, 6 cm)

Gera, para o URL dado:
  - qr-mesas-5cm.pdf e qr-mesas-6cm.pdf (A4, QR com 5x5 / 6x6 cm, número ao lado)
  - png/mesa-NN.png (QR + número, 600 dpi, QR com 6 cm)
e confirma, lendo cada PNG com um descodificador, que o QR abre o URL certo.
"""
import sys
from pathlib import Path

import segno
import zxingcpp
from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfgen import canvas

MESAS = 10
# temas com mais de um grupo: nome impresso → (tema, grupo); a mesa «1.1» abre ?u=1&g=2 (equipa própria no servidor)
GRUPOS = {'1.1': (1, 2), '2.2': (2, 2)}
GRUPOS_EXTRA = list(GRUPOS)


def url_da_mesa(base: str, n) -> str:
    if str(n) in GRUPOS:
        tema, grupo = GRUPOS[str(n)]
        return f"{base.rstrip('/')}/?u={tema}&g={grupo}"
    return f"{base.rstrip('/')}/?u={n}"


def matriz(url: str):
    qr = segno.make(url, error='h', micro=False)
    return [list(row) for row in qr.matrix], qr


def pdf(base: str, destino: Path, lado_mm, mesas=None) -> None:
    mesas = mesas or list(range(1, MESAS + 1))
    lados = lado_mm if isinstance(lado_mm, list) else [lado_mm] * len(mesas)
    lado_mm = max(lados)
    c = canvas.Canvas(str(destino), pagesize=A4)
    c.setTitle('QR Code da mesa ' + str(mesas[0]) if len(set(mesas)) == 1 else f'QR Codes das mesas · {lado_mm/10:g} cm')
    larg_num = lado_mm * 0.62
    tile_w, tile_h = lado_mm + larg_num, lado_mm
    gap_x, gap_y = 10 * mm, 10 * mm
    pw, ph = A4
    cols = 2
    rows = int((ph - 20 * mm + gap_y) // (tile_h * mm + gap_y))
    x0 = (pw - (cols * tile_w * mm + (cols - 1) * gap_x)) / 2
    y_top = ph - (ph - (rows * tile_h * mm + (rows - 1) * gap_y)) / 2
    cell_w, cell_h = tile_w, tile_h
    for i, n in enumerate(mesas):
        lado_mm = lados[i]
        larg_num = lado_mm * 0.62
        tile_w, tile_h = lado_mm + larg_num, lado_mm
        pos = i % (cols * rows)
        if i and pos == 0:
            c.showPage()
        col, row = pos % cols, pos // cols
        x = x0 + col * (cell_w * mm + gap_x)
        y = y_top - (row + 1) * cell_h * mm - row * gap_y + (cell_h - tile_h) * mm
        m, _ = matriz(url_da_mesa(base, n))
        quiet = 4
        size = len(m) + 2 * quiet
        mod = lado_mm * mm / size
        # linha de corte
        c.setDash(2, 2); c.setLineWidth(0.3); c.setStrokeGray(0.75)
        c.rect(x, y, tile_w * mm, tile_h * mm)
        c.setDash()
        c.setFillGray(0)
        for r, linha in enumerate(m):
            for k, v in enumerate(linha):
                if v:
                    c.rect(x + (k + quiet) * mod, y + tile_h * mm - (r + quiet + 1) * mod, mod * 1.002, mod * 1.002, stroke=0, fill=1)
        # número da mesa ao lado
        cx = x + lado_mm * mm + larg_num * mm / 2 - 1.5 * mm
        c.setFillColorRGB(0.031, 0.392, 0.725)
        c.setFont('Helvetica-Bold', lado_mm * 0.16 * mm / 1.0)
        c.drawCentredString(cx, y + tile_h * mm * 0.72, 'MESA')
        c.setFillGray(0)
        fs = lado_mm * (0.62 if len(str(n)) < 2 else 0.48 if len(str(n)) < 3 else 0.34) * mm
        c.setFont('Helvetica-Bold', fs)
        c.drawCentredString(cx, y + tile_h * mm * 0.22, str(n))
    c.save()


def fonte(px: int):
    for f in ['/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/Library/Fonts/Arial Bold.ttf', '/System/Library/Fonts/Helvetica.ttc']:
        try:
            return ImageFont.truetype(f, px)
        except OSError:
            continue
    return ImageFont.load_default()


def png(base: str, destino: Path, n, dpi: int = 600, lado_cm: float = 6) -> None:
    _, qr = matriz(url_da_mesa(base, n))
    lado_px = round(lado_cm / 2.54 * dpi)
    size = qr.symbol_size(border=4)[0]
    escala = max(1, lado_px // size)
    tmp = destino.with_suffix('.qr.png')
    qr.save(str(tmp), scale=escala, border=4)
    q = Image.open(tmp).convert('RGB').resize((lado_px, lado_px), Image.NEAREST)
    tmp.unlink()
    larg_num = round(lado_px * 0.62)
    img = Image.new('RGB', (lado_px + larg_num, lado_px), 'white')
    img.paste(q, (0, 0))
    d = ImageDraw.Draw(img)
    cx = lado_px + larg_num // 2
    d.text((cx, round(lado_px * 0.25)), 'MESA', fill=(8, 100, 185), font=fonte(round(lado_px * 0.16)), anchor='mm')
    d.text((cx, round(lado_px * 0.62)), str(n), fill='black', font=fonte(round(lado_px * (0.62 if len(str(n)) < 2 else 0.48 if len(str(n)) < 3 else 0.34))), anchor='mm')
    img.save(destino, dpi=(dpi, dpi))


def grupos(base: str, out: Path) -> None:
    """Um PDF por mesa extra (qr-mesa-1.1.pdf, …), com o QR em 6 cm, e o PNG."""
    (out / 'png').mkdir(parents=True, exist_ok=True)
    falhas = 0
    for g in GRUPOS_EXTRA:
        pdf(base, out / f'qr-mesa-{g}.pdf', 60, mesas=[g])
        f = out / 'png' / f'mesa-{g}.png'
        png(base, f, g)
        lidos = [r.text for r in zxingcpp.read_barcodes(Image.open(f))]
        ok = lidos == [url_da_mesa(base, g)]
        falhas += not ok
        print(f'{f.name}: {lidos} {"ok" if ok else "FALHOU"}')
    (out / 'URLS.txt').write_text(''.join(f'Mesa {g}: {url_da_mesa(base, g)}\n' for g in GRUPOS_EXTRA))
    sys.exit(1 if falhas else 0)


def main() -> None:
    if len(sys.argv) == 4 and sys.argv[3] == '--grupos':
        return grupos(sys.argv[1], Path(sys.argv[2]).expanduser())
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    base, out = sys.argv[1], Path(sys.argv[2]).expanduser()
    (out / 'png').mkdir(parents=True, exist_ok=True)
    pdf(base, out / 'qr-mesas-5cm.pdf', 50)
    pdf(base, out / 'qr-mesas-6cm.pdf', 60)
    falhas = 0
    for n in range(1, MESAS + 1):
        f = out / 'png' / f'mesa-{n:02d}.png'
        png(base, f, n)
        lidos = [r.text for r in zxingcpp.read_barcodes(Image.open(f))]
        esperado = url_da_mesa(base, n)
        estado = 'ok' if lidos == [esperado] else 'FALHOU'
        falhas += estado != 'ok'
        print(f'{f.name}: {lidos} {estado}')
    (out / 'URLS.txt').write_text('\n'.join(f'Mesa {n}: {url_da_mesa(base, n)}' for n in range(1, MESAS + 1)) + '\n')
    sys.exit(1 if falhas else 0)


if __name__ == '__main__':
    main()
