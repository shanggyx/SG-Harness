import base64
import io
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import attachments
from control import Pool


def archive(entries, name="bundle.zip"):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", 8) as out:
        for path, text in entries:
            out.writestr(path, text)
    return dict(name=name, mime="application/zip", content=base64.b64encode(buf.getvalue()).decode())


class TestAttachments(unittest.TestCase):
    def test_office(self):
        doc = archive([("word/document.xml", "<doc><p><t>正文</t></p></doc>")], "x.docx")
        ppt = archive([("ppt/slides/slide1.xml", "<slide><p><t>第一页</t></p></slide>")], "x.pptx")
        book = archive([("xl/sharedStrings.xml", "<sst><si><t>计划</t></si></sst>"),
                        ("xl/worksheets/sheet1.xml", '<sheet><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>25</v></c></row></sheet>')], "x.xlsx")
        bundle = attachments.prepare([doc, ppt, book])
        self.assertEqual(bundle.docs[0]["text"], "正文")
        self.assertIn("第一页", bundle.docs[1]["text"])
        self.assertIn("A1=计划 | B1=25", bundle.docs[2]["text"])

    def test_archive(self):
        item = archive([("src/data.csv", "item,total\nabc,700"), ("app.bin", b"\0SECRET")])
        body = attachments.prepare([item]).instruction()
        self.assertIn("abc,700", body)
        self.assertIn("app.bin", body)
        self.assertNotIn("SECRET", body)

    def test_untrusted_names_and_limits(self):
        for bad in ["../bad", "C:/bad", "\\\\host\\path", "file:stream"]:
            with self.assertRaises(ValueError):
                attachments.prepare([archive([(bad, "bad")])])
        with self.assertRaises(ValueError):
            attachments.prepare([archive([("big.txt", "x"*500000)])])
        with self.assertRaises(ValueError):
            attachments.prepare([archive([("word/document.xml", '<!DOCTYPE x><doc/>')], "x.docx")])
        with self.assertRaises(ValueError):
            attachments.prepare([dict(name="clip.mp4", mime="video/mp4", content="AA==")])

    def test_nine_with_audio(self):
        pair = dict(name="v.jpg", mime="image/jpeg", content="YWJj",
                    audio=dict(content="UklGRg==", ranges=[[0, 1]]))
        files = [pair] + [dict(name="p.pdf", text=str(i)) for i in range(8)]
        bundle = attachments.prepare(files)
        with self.assertRaisesRegex(ValueError, "9"):
            attachments.prepare(files + [pair])
        content = bundle.api_messages([dict(role="user", content="read")])[0]["content"]
        self.assertEqual([p["type"] for p in content], ["text", "image_url", "input_audio"])
        self.assertEqual(content[-1]["input_audio"]["format"], "wav")
        self.assertEqual(len(bundle.docs), 8)

    def test_scope(self):
        src = [dict(role="user", content="第一轮"), dict(role="user", content="第二轮")]
        payload = dict(name="x.png", mime="image/png", content="YWJj")
        bundle = attachments.prepare([payload, dict(name="x.pdf", text="receipt")])
        sent = bundle.api_messages(src)
        self.assertEqual(src[1]["content"], "第二轮")
        self.assertEqual(sent[0], src[0])
        self.assertIn("receipt", sent[1]["content"][0]["text"])
        self.assertEqual(sent[1]["content"][1]["image_url"]["url"], "data:image/png;base64,YWJj")
        with self.assertRaises(RuntimeError):
            with bundle.cli_files() as files:
                file = Path(files[0])
                self.assertEqual(file.read_bytes(), b"abc")
                raise RuntimeError("cancel")
        self.assertFalse(file.exists())

    def test_capability(self):
        with tempfile.TemporaryDirectory() as d, patch("connections.available", return_value=dict(codex=None, cursor="cursor", agy="agy", t3=None)):
            pool = Pool(Path(d))
            with self.assertRaisesRegex(ValueError, "图片通道"):
                pool.plan(dict(vision=True, prompt="inspect", readonly=True))
