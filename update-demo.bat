@echo off
cd /d "%~dp0"
git add -A || goto fail
git -c user.name="dragonevil14789-ctrl" -c user.email="dragonevil14789-ctrl@users.noreply.github.com" commit -q -m "Update demo"
echo Uploading ...
git push -f https://github.com/dragonevil14789-ctrl/scms-brs.git HEAD:gh-pages || goto fail
echo.
echo ===== DONE =====
pause
exit /b 0
:fail
echo.
echo ===== FAILED: send this window to Claude =====
pause
exit /b 1
