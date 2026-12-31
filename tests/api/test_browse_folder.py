"""Exercise the macOS picker without opening a native dialog in CI."""

import os
import subprocess
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from shimmer import server


def test_macos_picker_passes_user_text_as_arguments(tmp_path):
    title = 'Choose "Mix" – 100% done'
    folder = str(tmp_path / "Artist's mix")
    with patch.object(server.sys, "platform", "darwin"), patch("subprocess.run") as run:
        run.return_value.stdout = folder + "/\n"
        assert server._open_folder_dialog(folder, title) == os.path.normpath(folder)

    assert run.call_args.args[0] == ["/usr/bin/osascript", "-", title, folder]
    script = run.call_args.kwargs["input"]
    assert title not in script
    assert folder not in script


def test_macos_picker_cancel():
    with patch.object(server.sys, "platform", "darwin"), patch("subprocess.run") as run:
        run.return_value.stdout = "\n"
        assert server._open_folder_dialog(None, "Save") is None
    assert run.call_args.args[0][-1] == ""


@pytest.mark.parametrize("error", [OSError(), subprocess.TimeoutExpired("osascript", 300)])
def test_macos_picker_failure(error):
    with patch.object(server.sys, "platform", "darwin"), patch("subprocess.run", side_effect=error):
        with pytest.raises(HTTPException) as exc:
            server._open_folder_dialog(None, "Save")
    assert exc.value.status_code == 503
