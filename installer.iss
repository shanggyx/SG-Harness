#define Identity "local.sg.harness"
#define Title "SG Harness"
[Setup]
AppId={#Identity}
AppName={#Title}
AppVersion={#AppVersion}
AppVerName={#Title} {#AppVersion}
AppPublisher=SG Harness
VersionInfoVersion={#AppVersion}.0
DefaultDirName={localappdata}\Programs\SG Harness
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableWelcomePage=no
DisableDirPage=no
DisableProgramGroupPage=yes
WizardStyle=modern dynamic
UsePreviousTasks=yes
CloseApplications=no
RestartApplications=no
UninstallDisplayIcon={app}\SG Harness.exe
SetupIconFile={#Stage}\SG Harness.ico
OutputDir=dist
#ifdef Delta
OutputBaseFilename=SG-Harness-Setup-{#AppVersion}-x64
#else
OutputBaseFilename=SG-Harness-Full-{#AppVersion}-x64
#endif
Compression=lzma2/fast
SolidCompression=yes

[Languages]
Name: "zhcn"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Messages]
WelcomeLabel2=即将为当前 Windows 用户安装 [name/ver]。%n%n你可以选择程序安装位置、快捷方式和登录自启。已有账户、附件和工作区会保留在原位置。
SelectTasksLabel2=请选择快捷方式和登录启动偏好。
FinishedLabel=已安装 [name]。如果添加了开始菜单入口，按 Win + S 搜索「SG Harness」即可打开。
ConfirmUninstall=确定卸载 %1 并移除程序快捷方式吗？%n%n账户、附件和工作区会保留在本机。

[Tasks]
Name: "startmenu"; Description: "添加到开始菜单（支持 Win + S 搜索）"; GroupDescription: "快捷方式"
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "快捷方式"; Flags: unchecked
Name: "autostart"; Description: "登录 Windows 时自动启动SG Harness"; GroupDescription: "启动偏好"; Flags: unchecked

[Files]
#ifdef Delta
Source: "{#Stage}\resources\runtime.sha256"; DestName: "verify.sha256"; Flags: dontcopy
#endif
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{userprograms}\{#Title}"; Filename: "{app}\SG Harness.exe"; WorkingDir: "{app}"; IconFilename: "{app}\SG Harness.ico"; IconIndex: 0; AppUserModelID: "{#Identity}"; Tasks: startmenu; Flags: uninsneveruninstall
Name: "{userdesktop}\{#Title}"; Filename: "{app}\SG Harness.exe"; WorkingDir: "{app}"; IconFilename: "{app}\SG Harness.ico"; IconIndex: 0; AppUserModelID: "{#Identity}"; Tasks: desktopicon; Flags: uninsneveruninstall
Name: "{userstartup}\{#Title}"; Filename: "{app}\SG Harness.exe"; WorkingDir: "{app}"; IconFilename: "{app}\SG Harness.ico"; IconIndex: 0; AppUserModelID: "{#Identity}"; Comment: "SG Harness-managed:{#Title}.lnk"; Tasks: autostart; Flags: uninsneveruninstall

[InstallDelete]
Type: files; Name: "{userprograms}\{#Title}.lnk"; Tasks: not startmenu; Check: OwnLink('{userprograms}')
Type: files; Name: "{userdesktop}\{#Title}.lnk"; Tasks: not desktopicon; Check: OwnLink('{userdesktop}')
Type: files; Name: "{userstartup}\{#Title}.lnk"; Tasks: not autostart; Check: OwnLink('{userstartup}')

[UninstallDelete]
Type: files; Name: "{userprograms}\{#Title}.lnk"; Check: OwnLink('{userprograms}')
Type: files; Name: "{userdesktop}\{#Title}.lnk"; Check: OwnLink('{userdesktop}')
Type: files; Name: "{userstartup}\{#Title}.lnk"; Check: OwnLink('{userstartup}')


[Run]
Filename: "{app}\SG Harness.exe"; WorkingDir: "{app}"; Description: "立即启动SG Harness"; Flags: nowait postinstall skipifsilent

[Code]
var
  ShortcutDefaultsSet: Boolean;
#ifdef Delta
  FullDownload: TDownloadWizardPage;
  HandedOff: Boolean;
#endif

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
  AppExe: String;
begin
  if (CurStep <> ssPostInstall) or not WizardSilent or (GetEnv('SGH_RESTART') <> '1') then exit;
  AppExe := ExpandConstant('{app}\SG Harness.exe');
  if CompareText(GetEnv('SGH_EXE'), AppExe) <> 0 then exit;
  { Older updaters wait for the installer's entire process tree. Ask the
    desktop shell to open the application independently. }
  if Exec(ExpandConstant('{win}\explorer.exe'), '"' + AppExe + '"',
          ExpandConstant('{app}'), SW_SHOWNORMAL, ewNoWait, Code) then begin
    Log('SG Harness: relaunch requested from the updated install directory');
    { Old helpers check immediately when the installer exits. }
    if GetEnv('SGH_WAIT_WINDOW') <> '1' then Sleep(2500);
  end else
    Log('SG Harness: desktop launch failed; updater will retry: ' + IntToStr(Code));
end;

function LinkName(Folder: String): String;
begin
  Result := ExpandConstant(Folder + '\{#Title}.lnk');
end;

function OwnLink(Folder: String): Boolean;
var
  Shell, Link: Variant;
begin
  Result := False;
  if not FileExists(LinkName(Folder)) then exit;
  try
    Shell := CreateOleObject('WScript.Shell');
    Link := Shell.CreateShortcut(LinkName(Folder));
    Result := (CompareText(Link.TargetPath, ExpandConstant('{app}\SG Harness.exe')) = 0)
      and (Link.Arguments = '');
  except
    Log('Cannot verify shortcut ' + LinkName(Folder));
  end;
end;

function Conflict(Folder, Task: String): Boolean;
begin
  Result := WizardIsTaskSelected(Task) and FileExists(LinkName(Folder)) and not OwnLink(Folder);
end;

{ Use the current links on upgrade. A manually removed desktop icon should
  not come back just because an older installer remembered it as selected. }
procedure PreserveShortcut(Folder, Task: String);
begin
  if OwnLink(Folder) then
    WizardSelectTasks(Task)
  else
    WizardSelectTasks('!' + Task);
  Log('SG Harness: preserving shortcut preference for ' + Task);
end;

procedure SetShortcutDefaults;
var
  I: Integer;
  Arg, Previous: String;
  DesktopSpecified, StartupSpecified: Boolean;
begin
  if ShortcutDefaultsSet then exit;
  ShortcutDefaultsSet := True;
  DesktopSpecified := False;
  StartupSpecified := False;
  for I := 1 to ParamCount do begin
    Arg := Uppercase(ParamStr(I));
    if (Pos('/TASKS=', Arg) = 1) or (Pos('/LOADINF=', Arg) = 1) then exit;
    if Pos('/MERGETASKS=', Arg) = 1 then begin
      if Pos('DESKTOPICON', Arg) > 0 then DesktopSpecified := True;
      if Pos('AUTOSTART', Arg) > 0 then StartupSpecified := True;
    end;
  end;
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#Identity}_is1', 'InstallLocation', Previous) then exit;
  if CompareText(AddBackslash(Previous), AddBackslash(ExpandConstant('{app}'))) <> 0 then exit;
  if not DesktopSpecified then PreserveShortcut('{userdesktop}', 'desktopicon');
  if not StartupSpecified then PreserveShortcut('{userstartup}', 'autostart');
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpSelectTasks then SetShortcutDefaults;
end;

#ifdef Delta
function CheckBase(Folder: String): String;
var
  Lines: TArrayOfString;
  I: Integer;
  Relative, Filename, Previous, RegisteredVersion: String;
begin
  Result := '未找到兼容的运行环境。请使用 SG-Harness-Full-{#AppVersion}-x64.exe 完整安装，或重新打开增量包获取完整包。';
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#Identity}_is1','InstallLocation',Previous) then exit;
  if CompareText(AddBackslash(Previous), Folder) <> 0 then exit;
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#Identity}_is1','DisplayVersion',RegisteredVersion) then exit;
  if not FileExists(Folder+'SG Harness.exe') then exit;
  if (RegisteredVersion='3.8.5') and (CompareText(GetSHA256OfFile(Folder+'SG Harness.exe'),'{#LegacyHash}') <> 0) then exit;
  if not FileExists(ExpandConstant('{tmp}\verify.sha256')) then ExtractTemporaryFile('verify.sha256');
  if not LoadStringsFromFile(ExpandConstant('{tmp}\verify.sha256'),Lines) then exit;
  if GetArrayLength(Lines)<10 then exit;
  for I:=0 to GetArrayLength(Lines)-1 do begin
    if Lines[I] = '' then continue;
    Relative:=Copy(Lines[I],67,Length(Lines[I]));
    StringChangeEx(Relative,'/','\',True);
    Filename:=Folder+Relative;
    if not FileExists(Filename) or (CompareText(GetSHA256OfFile(Filename),Copy(Lines[I],1,64)) <> 0) then begin
      Log('Incompatible runtime: '+Relative);
      exit;
    end;
  end;
  Log('SG Harness incremental runtime verified');
  Result:='';
end;

procedure InitializeWizard;
begin
  FullDownload := CreateDownloadPage('获取完整安装包', '下载后将校验文件，再打开完整安装向导。', nil);
  FullDownload.ShowBaseNameInsteadOfUrl := True;
  WizardForm.WelcomeLabel2.Caption := '这是 SG Harness 增量更新包。' + #13#10#13#10 +
    '点击下一步检查本机运行环境。首次安装、卸载后重装或文件不完整时，可选择获取同版本的完整安装包。' + #13#10#13#10 +
    '离线安装时，可直接运行文件名含 Full 的完整包。';
end;

procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if HandedOff then begin
    Cancel := True;
    Confirm := False;
  end;
end;

procedure OfferFull;
var
  Name, Source, Destination, URL: String;
  Code: Integer;
  Local: Boolean;
begin
  Name := 'SG-Harness-Full-{#AppVersion}-x64.exe';
  URL := 'https://github.com/shanggyx/SG-Harness/releases/download/v{#AppVersion}/' + Name;
  Source := ExpandConstant('{src}\') + Name;
  Destination := ExpandConstant('{tmp}\') + Name;
  Local := FileExists(Source);
  if Local then begin
    if MsgBox('缺少完整运行环境。使用同目录的 ' + Name + ' 进行安装吗？', mbConfirmation, MB_YESNO) <> IDYES then exit;
    if not CopyFile(Source, Destination, False) then RaiseException('无法复制完整安装包，请检查磁盘空间。');
    Log('SG Harness: using local full installer');
  end else begin
    if MsgBox('本机缺少兼容的运行环境，单独使用增量包无法完成安装。' + #13#10 +
      '是否从 GitHub 下载并校验完整包，再打开安装向导？' + #13#10 + Name, mbConfirmation, MB_YESNO) <> IDYES then exit;
    FullDownload.Clear;
    FullDownload.Add(URL, Name, '{#FullHash}');
    FullDownload.Show;
    try
      FullDownload.Download;
    finally
      FullDownload.Hide;
    end;
  end;
  if CompareText(GetSHA256OfFile(Destination), '{#FullHash}') <> 0 then
    RaiseException('完整安装包校验失败，已阻止运行。请移走损坏的文件后重试。');
  Log('SG Harness: verified full installer');
  WizardForm.Enabled := False;
  try
    if not Exec(Destination, '/SP-', ExpandConstant('{tmp}'), SW_SHOWNORMAL, ewWaitUntilTerminated, Code) then
      RaiseException('无法启动完整安装向导。');
    if Code = 0 then begin
      HandedOff := True;
      Log('SG Harness: full installer completed');
      { Close only after the wizard has returned from NextButtonClick. }
      PostMessage(WizardForm.Handle, $0010, 0, 0);
    end else
      Log('SG Harness: full installer exited ' + IntToStr(Code));
  finally
    WizardForm.Enabled := True;
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Previous: String;
begin
  Result := True;
  { Silent updates use the app's signed manifest. Never prompt or download there. }
  if WizardSilent or (CurPageID <> wpWelcome) then exit;
  Previous := '';
  RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#Identity}_is1', 'InstallLocation', Previous);
  if Previous <> '' then begin
    try
      if CheckBase(AddBackslash(Previous)) = '' then exit;
    except
      Log('SG Harness: runtime check failed: ' + GetExceptionMessage);
    end;
  end;
  Result := False;
  try
    OfferFull;
  except
    if not FullDownload.AbortedByUser then
      MsgBox(GetExceptionMessage + #13#10 + '也可以在 GitHub Releases 手动下载同版本 Full 完整包。', mbError, MB_OK);
  end;
end;
#endif

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Folder, Previous: String;
  Item: TFindRec;
begin
  Result := '';
  if WizardSilent then SetShortcutDefaults;
  Folder := AddBackslash(ExpandConstant('{app}'));
#ifdef Delta
  Result := CheckBase(Folder);
  if Result <> '' then exit;
#endif
  if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#Identity}_is1', 'InstallLocation', Previous) and (Previous <> '') then begin
    if CompareText(AddBackslash(Previous), Folder) <> 0 then begin
      Result := 'SG Harness已安装在 ' + Previous + '。请原地升级，或先卸载再更换安装位置。工作区会保留。';
      exit;
    end;
  end else if DirExists(Folder) then begin
    Result := '请选择新的或空的安装文件夹，以免覆盖已有文件。';
    if not FindFirst(Folder + '*', Item) then exit;
    try
      repeat
        if (Item.Name <> '.') and (Item.Name <> '..') then exit;
      until not FindNext(Item);
    finally
      FindClose(Item);
    end;
    Result := '';
  end;
  if Conflict('{userprograms}', 'startmenu') or Conflict('{userdesktop}', 'desktopicon') or Conflict('{userstartup}', 'autostart') then
    Result := '检测到同名快捷方式指向其他程序。请先将其重命名，或取消对应选项。';
end;

