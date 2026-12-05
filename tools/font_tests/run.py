#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Exercise the production font rasterizer with static and variable SFNT fixtures."""
import pathlib,struct,subprocess,sys
ROOT=pathlib.Path(__file__).resolve().parents[2]
OUT=ROOT/'build/font-tests';OUT.mkdir(parents=True,exist_ok=True)
source=(ROOT/'components/tos_font/assets/builtin.ttf').read_bytes()
def checksum(data):
    data+=bytes((-len(data))%4)
    return sum(struct.unpack('>'+str(len(data)//4)+'I',data))&0xffffffff
def static_font(weight,path,zero_advance=False):
    data=bytearray(source);entries=[];head=None
    for pos in range(12,12+16*struct.unpack_from('>H',data,4)[0],16):
        tag,_,start,size=struct.unpack_from('>4sIII',data,pos)
        if tag in (b'fvar',b'gvar'):data[pos:pos+4]=b'zz'+tag[0:2]
        # 名字表也藏起来：内置字体是思源宋体，样本不改名会被当成“同家族”直接换成内置字体（0.0.22 的规则），测不到
        # 卡上字体那条路。/ Hide the name table too: the built-in font is Noto Serif CJK, and a sample keeping its name
        # would count as the same family and be swapped for the built-in font (the 0.0.22 rule), missing the card path.
        if tag==b'name':data[pos:pos+4]=b'zzna'
        if tag==b'OS/2':struct.pack_into('>H',data,start+4,weight)
        if tag==b'head':head=start
        entries.append((pos,start,size))
    assert head is not None
    if zero_advance:
        tables={bytes(data[pos:pos+4]):(start,size) for pos,start,size in entries}
        cmap=tables[b'cmap'][0];gid=0
        for n in range(struct.unpack_from('>H',data,cmap+2)[0]):
            sub=cmap+struct.unpack_from('>I',data,cmap+4+n*8+4)[0]
            if struct.unpack_from('>H',data,sub)[0]!=4:continue
            count=struct.unpack_from('>H',data,sub+6)[0]//2
            for k in range(count):
                end=struct.unpack_from('>H',data,sub+14+k*2)[0]
                start=struct.unpack_from('>H',data,sub+16+count*2+k*2)[0]
                if not start<=ord('H')<=end:continue
                delta=struct.unpack_from('>h',data,sub+16+count*4+k*2)[0]
                where=sub+16+count*6+k*2;relative=struct.unpack_from('>H',data,where)[0]
                glyph=struct.unpack_from('>H',data,where+relative+2*(ord('H')-start))[0] if relative else ord('H')
                gid=(glyph+delta)&0xffff if glyph else 0
                break
            if gid:break
        assert gid>0 and gid<struct.unpack_from('>H',data,tables[b'hhea'][0]+34)[0]
        struct.pack_into('>H',data,tables[b'hmtx'][0]+gid*4,0)
    struct.pack_into('>I',data,head+8,0)
    for pos,start,size in entries:struct.pack_into('>I',data,pos+4,checksum(bytes(data[start:start+size])))
    struct.pack_into('>I',data,head+8,(0xb1b0afba-checksum(bytes(data)))&0xffffffff)
    path.write_bytes(data)
static_font(400,OUT/'regular.ttf');static_font(700,OUT/'bold.ttf')
static_font(400,OUT/'zero-advance.ttf',True)
obj=OUT/'builtin_ttf.o'
if sys.platform=='darwin':
    subprocess.run([sys.executable,str(ROOT/'tools/render/embed_macos.py'),str(ROOT/'components/tos_font/assets/builtin.ttf'),'builtin_ttf',str(obj)],check=True)
else:
    subprocess.run(['ld','-r','-b','binary','-o',str(obj),'builtin.ttf'],cwd=ROOT/'components/tos_font/assets',check=True)
cmd=['cc','-std=gnu11','-O1','-w']
for p in ['tools/render/stubs','drivers/epdiy/src','drivers/epdiy/include','components/tos_font/include','components/tos_font','components/tos_mem/include']:
    cmd+=['-I'+str(ROOT/p)]
binary=OUT/'font_weight'
subprocess.run(cmd+[str(ROOT/'tools/font_tests/test_font_weight.c'),str(ROOT/'components/tos_font/ttf_font.c'),str(obj),'-lm','-o',str(binary)],check=True)
subprocess.run([str(binary),str(OUT/'regular.ttf'),str(OUT/'bold.ttf'),str(OUT/'zero-advance.ttf')],check=True)
