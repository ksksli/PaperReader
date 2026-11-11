"""JSON-lines worker for the bundled Python 3.13 runtime; secrets arrive on stdin."""
import sys
from pathlib import Path

WORKER_DIR=Path(__file__).resolve().parent
# Portable layout: engine/engine_worker.py + engine/desktop/reference_guard.py.
# Source layout: desktop/engine_worker.py + desktop/reference_guard.py.
ROOT=WORKER_DIR if (WORKER_DIR/'desktop/reference_guard.py').is_file() else WORKER_DIR.parent
sys.path.insert(0,str(Path(sys.executable).resolve().parent.parent/'site-packages'))
sys.path.insert(0,str(ROOT))

import asyncio
import contextlib
import json
import multiprocessing
import threading
import os
from urllib.parse import urlsplit

# Windows multiprocessing re-imports this module in each translation child.
# Install before any translator/BabelDOC consumer can bind the asset functions.
from desktop.asset_guard import install as install_asset_guard
if __name__ != "__main__":
    install_asset_guard()

if os.environ.get('PAPER_READER_LOCAL_TEST')=='1':
    import socket
    _connect=socket.socket.connect
    def _local_connect(sock,address):
        if isinstance(address,tuple) and address[0] not in ('127.0.0.1','localhost','::1'):
            raise RuntimeError('Local test forbids non-loopback connections')
        return _connect(sock,address)
    socket.socket.connect=_local_connect


def emit(value):
    sys.__stdout__.write(json.dumps(value,ensure_ascii=True,default=str)+'\n')
    sys.__stdout__.flush()


def preparation(step, stage):
    emit({'type':'progress_update','phase':'preparing',
          'stage':f'准备环境 · {stage}（{step}/5）', 'overall_progress':step * 20})


async def run(request):
    secret = str(request.get('key') or '').strip()
    if not secret or any(ord(char) < 33 or ord(char) > 126 for char in secret):
        raise ValueError('API Key 含非 ASCII 字符、空格或不可见字符，请重新粘贴服务商提供的原始 API Key 并保存。')
    request['key'] = secret
    preparation(0, "检查本地资源环境")
    install_asset_guard()
    preparation(1, "加载翻译依赖")
    from importlib.metadata import version
    if version('pdf2zh-next')!='2.10.2' or version('babeldoc')!='0.7.1':
        raise RuntimeError('Translation runtime version mismatch')
    from pdf2zh_next.config.model import SettingsModel
    from pdf2zh_next.config.translate_engine_model import OpenAISettings
    from pdf2zh_next.high_level import do_translate_async_stream
    from desktop.reference_guard import prepare, restore, SYSTEM_PROMPT
    import tempfile
    preparation(2, "创建翻译配置")
    config=request['config']
    mock=bool(config.get('_local_mock')) and urlsplit(config['baseUrl']).hostname in ('127.0.0.1','localhost','::1')
    scope=str(config.get('scope') or 'body')
    custom_pages=str(config.get('pages') or '').strip() or None
    settings=SettingsModel(translate_engine_settings=OpenAISettings(
        openai_api_key=request['key'],openai_base_url=config['baseUrl'],openai_model=config['model'],
        openai_timeout=str(config['timeout']),support_llm='no' if mock else 'yes'),
        translation={'lang_in':config['langIn'],'lang_out':config['langOut'],'output':request['output'],
                     'qps':config['qps'],'pool_max_workers':config['concurrency'],'no_auto_extract_glossary':True,'ignore_cache':bool(request.get('force')),
                     'custom_system_prompt':SYSTEM_PROMPT},
        pdf={'no_dual':True,'no_mono':False,'watermark_output_mode':'no_watermark',
             'disable_rich_text_translate':mock,
             # "全文" 与 "自定义页码" 直接把页码范围交给引擎；默认范围走下方的参考文献裁剪
             'pages':custom_pages if scope in ('all','custom') else None})
    preparation(3, "检查翻译范围")

    async def translation_events(source):
        preparation(4, "启动解析与排版引擎")
        started = False
        async for event in do_translate_async_stream(settings, source):
            if not started:
                preparation(5, "准备完成")
                # Briefly show the completed preparation bar before reusing it.
                await asyncio.sleep(0.15)
                emit({'type':'progress_update','stage':'开始解析与翻译','overall_progress':0})
                started = True
            yield event

    async def consume():
        if scope in ('all','custom'):
            # 明确要求全文：不裁剪参考文献，直接将原始文件交给引擎
            async for event in translation_events(request['source']):
                if event['type']=='finish':
                    result=event['translate_result']
                    final_path = str(result.mono_pdf_path)
                    if scope == 'custom' and request.get('previous_translation'):
                        from desktop.page_merge import merge_pages
                        emit({'type':'progress_update','stage':'合并已翻译页面','overall_progress':99})
                        final_path = await asyncio.to_thread(merge_pages, request['source'],
                            request['previous_translation'], final_path, custom_pages,
                            Path(request['output']) / 'merged-translation.pdf')
                    emit({'type':'finish','path':final_path,
                          'seconds':getattr(result,'total_seconds',None)})
                elif event['type']!='error':
                    emit({k:v for k,v in event.items() if k!='translate_result'})
            return
        # Keep excluded material out of the input, not merely out of the prompt.
        # BabelDOC may retain the input handle until this worker exits on Windows.
        # The GUI removes a surviving input file after QProcess.finished.
        with tempfile.TemporaryDirectory(dir=request['output'],prefix='.body-',ignore_cleanup_errors=True) as temporary:
            source, boundary = await asyncio.to_thread(prepare, request['source'], temporary)
            if boundary:
                preparation(3, '参考文献边界已识别；保留后续原文')
                if not boundary['has_body']:
                    import shutil
                    destination=Path(request['output'])/'original-references.pdf'
                    shutil.copy2(request['source'], destination)
                    emit({'type':'finish','path':str(destination),'seconds':0})
                    return
            async for event in translation_events(source):
                if event['type']=='finish':
                    result=event['translate_result']
                    destination=Path(request['output'])/'translated-body-with-original-references.pdf'
                    path=await asyncio.to_thread(restore, request['source'], str(result.mono_pdf_path), boundary, destination)
                    emit({'type':'finish','path':path,'seconds':getattr(result,'total_seconds',None)})
                elif event['type']!='error':
                    emit({k:v for k,v in event.items() if k!='translate_result'})
    task=asyncio.create_task(consume())
    loop=asyncio.get_running_loop()
    def commands():
        for line in sys.stdin:
            try:
                if json.loads(line).get('cancel'):
                    loop.call_soon_threadsafe(task.cancel)
                    return
            except (ValueError,RuntimeError):
                pass
    threading.Thread(target=commands,daemon=True).start()
    try:
        await task
    except asyncio.CancelledError:
        emit({'type':'cancelled'})
    except Exception as error:
        text=getattr(error,'raw_message',str(error))
        text=text.replace(request['key'],'[redacted]') if request['key'] else text
        emit({'type':'error','error_type':type(error).__name__,'message':text[:700]})


if __name__=='__main__':
    multiprocessing.freeze_support()
    try:
        request=json.loads(sys.stdin.readline())
        # Keep libraries' stdout out of the event protocol, including spawned children.
        with contextlib.redirect_stdout(sys.stderr):
            asyncio.run(run(request))
    except Exception as error:
        emit({'type':'error','error_type':type(error).__name__,'message':str(error).replace(locals().get('request',{}).get('key','\0'),'[redacted]')[:1000]})
