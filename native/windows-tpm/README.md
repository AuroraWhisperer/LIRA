# Windows TPM 设备登录适配器

Electron 主进程通过 `createWindowsTpmAdapter()` 使用当前 Windows 用户的 Microsoft Platform Crypto Provider。`scope` 为 `{ origin, accountName }`。密钥名为 `LIRA.Login.v1.` 加规范化 HTTPS origin、换行及规范化账号名的 SHA-256 小写十六进制摘要。用未导入、不可导出的 RSA-2048 签名钥进行登记，服务端核验其 TPM 属性。 [主进程接口](../../src/electron/license/windows-tpm.js) · [Microsoft 平台密钥证明](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/component-updates/tpm-key-attestation)

## 桌面调用

| 调用 | 结果 |
| --- | --- |
| `await adapter.openExisting(scope)` | 只打开已有签名钥，返回 `key`。只有打开指定名称返回 `NTE_BAD_KEYSET` 才返回 `null`。日常查找和签名均不读取 EK 或 AK。 |
| `await adapter.prepareEnrollment(scope)` | 仅在用户提交登记时调用。预查 RSA EK 证书，按名打开候选，确认缺失才创建。发生同名竞争时重新打开一次，保留现有密钥。`createForEnrollment` 是同一入口。 |
| `key.keyId`、`key.publicKeyPem` | SHA-256(SPKI DER) 及对应 PEM。调用方与挑战中的账号、设备和许可证关联。 |
| `await key.sign(canonical)` | 对 UTF-8 文本计算 SHA-256，用同名同公钥的 CNG 句柄执行 RSA PKCS#1 v1.5 签名，返回标准 base64。桌面授权调用名为 `signCanonical`。 |
| `await key.getEnrollmentMaterial()` | 仅在登记时读取与 EK 公钥匹配的制造商证书和账号专属 `.AK` 公钥区域。返回 `{ attestation: { ekCertificate, akPublic } }`，供主进程发给 `key-enrollment/start`。 |
| `await key.attest(start)` | 接收原始 `nonce`、`credentialBlob` 和 `encryptedSecret`。PCP 在同一个 AK 句柄上取得认证声明并完成凭据激活。结果作为 `/activate` 的 `proof`，与 `start.enrollmentId` 一起提交。 |

`DEVICE_HARDWARE_UNSUPPORTED` 表示系统确认缺少兼容 TPM、识别出 TPM 1.2、模拟器或平台不受支持。`DEVICE_TPM_HELPER_UNAVAILABLE` 表示构建缺少受信集成或启动失败。`DEVICE_TPM_HELPER_UNTRUSTED` 表示签名或完整性检查失败。`DEVICE_ATTESTATION_UNAVAILABLE` 表示当前提供程序、证书或签名配置无法提供所需的证明。后面三类错误均不能判定原机密钥丢失。访问拒绝、忙、暂时不可读、密钥损坏与换钥分别返回 `DEVICE_KEY_ACCESS_DENIED`、`DEVICE_KEY_BUSY`、`DEVICE_KEY_UNAVAILABLE`、`DEVICE_KEY_CORRUPT` 和 `DEVICE_KEY_MISMATCH`。凭据或证明验证失败结束本次登记。适配器不切换到软件密钥。 [NCryptOpenKey](https://learn.microsoft.com/en-us/windows/win32/api/ncrypt/nf-ncrypt-ncryptopenkey) · [NCryptCreatePersistedKey](https://learn.microsoft.com/en-us/windows/win32/api/ncrypt/nf-ncrypt-ncryptcreatepersistedkey) · [NCryptSignHash](https://learn.microsoft.com/en-us/windows/win32/api/ncrypt/nf-ncrypt-ncryptsignhash)

## 服务端交接

字段使用标准、有填充的 base64。`ekCertificate` 为叶证书 DER，`akPublic` 与 `signingPublic` 为去除外层长度的 `TPMT_PUBLIC`。32 字节 `nonce` 原样传给 `NCryptCreateClaim`。Windows SDK 的 `NCRYPT_CLAIM_WEB_AUTH_SUBJECT_ONLY` 提供 `certifyInfo`、原始 RSA 签名和公钥区域。适配器检查 nonce、应用公钥及其 Name，并按已核对的 AK 算法将签名编码为 `TPMT_SIGNATURE`。`PCP_TPM12_IDACTIVATION` 在 TPM 2.0 上接受连续的两个含长度 TPM2B，解封的 32 字节结果为 `secret`。EK 证书、证明和解封结果仅在登记流程传递，不写入日志或应用数据。 [Microsoft PCP 参考实现及说明](https://github.com/microsoft/TSS.MSR/tree/main/PCPTool.v11) · [Windows 密钥证明中的 EK 和 AK 信任](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-wcce/adc2aab5-701b-4f91-9dc0-5615543712bf)

## 构建与验收

`node scripts/build-windows-tpm.js` 仅用本机 Windows x64 .NET Framework 编译器生成待测 DLL，输出到仓库 `tmp/windows-tpm-build/`。`node --test test/license/windows-tpm.test.js` 使用软件夹具、编码与拒绝路径，无需连接 TPM。

`npm run dist:win:tpm` 单独生成硬件登录安装包，在归档内的 `package.json` 写入 `liraWindowsTpm: true`。此构建读取 `LIRA_WINDOWS_TPM_SIGNER_SHA256` 和签名工具凭据，编译并签名 DLL，将核验后的发布者写入更新配置。应用启用 ASAR 完整性校验及仅从 ASAR 加载的 Electron fuses。最终安装器校验覆盖构建标记、应用、DLL、摘要和唯一更新发布者。系统 Windows PowerShell 在加载程序集前再次验证应用 EXE 和 DLL。[构建工具](../../scripts/sign-windows.js) · [Electron ASAR 完整性](https://www.electronjs.org/docs/latest/tutorial/asar-integrity)

外部验收需要经审核的物理 TPM 制造商 EK 根和中间证书、已签安装包，以及两台获授权的真实 Windows 电脑。核对实际 PCP/固件支持和权限、并发登记与中断后复用、清空应用数据后的原机签名、切换 Windows 用户后的隔离、另一台设备无法复用，以及篡改安装组件时的拒绝。服务端最终检查 EK 信任链、AK 凭据激活、当前挑战、认证签名、密钥属性和激活所用 SPKI。夹具结果只用于验收协议编码。
