"""Only exact, public Python modules from the pinned desktop SDK.

The wheel in desktop/backend-requirements.txt supplies these digests. Never trust
a RECORD, package name, or version in the inspected project to set this policy.
Recheck the published wheel when upgrading. Unknown versions stay filtered.
"""

ANCHORS = {
    'anthropic-2.8.0.dist-info/METADATA': '0dcd9e6b271f9731820d57ca19aceaacc65084df0f3becfe9befa4e146ea3b7e',
    'anthropic/__init__.py': '6c61b851fcbe1df7c995a7045b39a983e89459daced069f8153ea42190c2caf1',
}

MODULES = {
    'anthropic/lib/credentials/__init__.py': (
        1335,
        '9748e2cbc54e5384910a6904a7a77f99602bc8e6990d490ca41adb1c64ff2746',
    ),
    'anthropic/lib/credentials/_auth.py': (
        4124,
        '7d139cbe610377fb9bccc716945721c257764512805a36938619b51985e807f4',
    ),
    'anthropic/lib/credentials/_cache.py': (
        15887,
        'dd48b148c7f40521d01ca3070b45791d4158cac39c137162becbf56c869623dc',
    ),
    'anthropic/lib/credentials/_chain.py': (
        6533,
        '2de20f5e9ab65b3df469210e74babaddddbeabc842c8a75dc4e5f2055f73b07b',
    ),
    'anthropic/lib/credentials/_close.py': (
        1987,
        '8a66c7e3c36ef7e8a498bd416767067aea38ae9c50cd34524a90f14f18e0d587',
    ),
    'anthropic/lib/credentials/_constants.py': (
        9878,
        '5c90353557bc5334d9803cc1b9dc88fd47762c2bbaa21791ebf5733d8db1cb76',
    ),
    'anthropic/lib/credentials/_providers.py': (
        41225,
        'c46685b391f54820490e98d40c1ae7897e9bfea8322f53a970c5060503f993ea',
    ),
    'anthropic/lib/credentials/_secrets.py': (
        4260,
        '2b661722be471520a0d95ea98095c8b4aa3792ed8914e88d80dcc07807bd266f',
    ),
    'anthropic/lib/credentials/_types.py': (
        5095,
        '469a5161321ba593603c42b8d2d135fee503a7142a073d7addcc23ac981ea840',
    ),
    'anthropic/lib/credentials/_workload.py': (
        16341,
        '8ff261d48f56c53c2f80f12720d3832a3f68064b199f0c4442afbb04569b61e3',
    ),
    'anthropic/resources/beta/vaults/credentials.py': (
        54088,
        '20512724f028e923f860409122f3d1e6e5eda8e8aec31004f97f708acff4aa87',
    ),
    'anthropic/types/organization/service_account.py': (
        1654,
        '1bf3d9e5702af18393c285385a112fd4ce3ba68464e93fa6c2f4cdcf3d7fb46b',
    ),
}
