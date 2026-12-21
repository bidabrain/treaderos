# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# 中文：生成 MOBI 测试样本用的 EPUB（四章、一张插图、一个脚注、封面）。样本是用 calibre 转出来的：
#   python tools/mobi_fixtures/make_epub.py /tmp/out
#   ebook-convert /tmp/out/small.epub sample.mobi --mobi-file-type old      # 旧版 MOBI
#   ebook-convert /tmp/out/small.epub sample.azw3                            # 只有 KF8
#   ebook-convert /tmp/out/small.epub sample_kf8.mobi --mobi-file-type both  # 旧版加 KF8
#   ebook-convert /tmp/out/big.epub long.azw3                                # 三章长文，测超大文件分组 / long chapters for grouping
# 内容是这个脚本自己写的，没有版权问题。
# English: Builds the EPUB behind the MOBI test samples (four chapters, an illustration, a footnote, a cover). The
# samples were converted with calibre using the commands above; the text is written by this script.
import zipfile, struct, zlib, sys
def png(w,h):
    raw=b''.join(b'\x00'+bytes(((x*255)//max(w-1,1)) for x in range(w)) for y in range(h))
    def ch(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
    return b'\x89PNG\r\n\x1a\n'+ch(b'IHDR',struct.pack('>IIBBBBB',w,h,8,0,0,0,0))+ch(b'IDAT',zlib.compress(raw))+ch(b'IEND',b'')
def book(path, n_ch, big=False):
    z=zipfile.ZipFile(path,'w')
    z.writestr(zipfile.ZipInfo('mimetype'),'application/epub+zip')
    z.writestr('META-INF/container.xml','<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
    items=[];spine=[];nav=[]
    for i in range(1,n_ch+1):
        paras=''.join(f'<p>第 {i} 章第 {k} 段。Chapter {i} paragraph {k}: the quick brown fox jumps over the lazy dog. 敏捷的棕色狐狸跳过了懒狗，“引号”与……省略号。</p>' for k in range(1,(400 if big else 6)))
        extra=''
        if i==1: extra='<p class="c">Centered <b>bold</b> and <i>italic</i> text<sup><a id="r1" href="ch3.xhtml#n1">1</a></sup>.</p><div><img src="img.png" alt="pic"/></div>'
        if i==3: extra='<p id="n1">Footnote one: a note about the fox.</p>'
        z.writestr(f'OEBPS/ch{i}.xhtml',f'<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>C{i}</title><link rel="stylesheet" href="s.css" type="text/css"/></head><body><h1>第{i}章 Chapter {i}</h1>{extra}{paras}</body></html>')
        items.append(f'<item id="c{i}" href="ch{i}.xhtml" media-type="application/xhtml+xml"/>'); spine.append(f'<itemref idref="c{i}"/>')
        nav.append(f'<navPoint id="n{i}" playOrder="{i}"><navLabel><text>第{i}章 Chapter {i}</text></navLabel><content src="ch{i}.xhtml"/></navPoint>')
    z.writestr('OEBPS/s.css','p.c{text-align:center} h1{text-align:center;font-size:1.5em}')
    z.writestr('OEBPS/img.png',png(120,80)); z.writestr('OEBPS/cover.png',png(300,400))
    z.writestr('OEBPS/toc.ncx','<?xml version="1.0" encoding="utf-8"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head/><docTitle><text>T</text></docTitle><navMap>'+''.join(nav)+'</navMap></ncx>')
    z.writestr('OEBPS/content.opf','<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试之书 Test Book</dc:title><dc:creator>作者 Author</dc:creator><dc:language>zh</dc:language><dc:identifier id="id">x1</dc:identifier><meta name="cover" content="cov"/></metadata><manifest>'+''.join(items)+'<item id="css" href="s.css" media-type="text/css"/><item id="img" href="img.png" media-type="image/png"/><item id="cov" href="cover.png" media-type="image/png"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest><spine toc="ncx">'+''.join(spine)+'</spine></package>')
    z.close()
book(sys.argv[1]+'/small.epub',4)
book(sys.argv[1]+'/big.epub',3,True)
