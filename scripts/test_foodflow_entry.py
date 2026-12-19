import unittest
import foodflow_entry as ff

class Routes(unittest.TestCase):
    def test_exact(self):
        for name in ['*','@','www','admin','a.b','bad;name','api','-xx','foo\n']:
            with self.assertRaises(ValueError): ff.host(name)
        self.assertEqual(ff.host('vdoh'),'vdoh.food-flow.ru')

    def test_dns(self):
        zone = [dict(subname='*',rectype='A',content=ff.MAIN)]
        self.assertEqual(ff.change(zone,'vdoh','main'),None)
        self.assertEqual(ff.change(zone,'vdoh','nuhov'),'add_alias')
        zone.append(dict(subname='vdoh',rectype='A',content=ff.EDGE))
        self.assertIsNone(ff.change(zone,'vdoh','nuhov'))
        self.assertEqual(ff.change(zone,'vdoh','main'),'remove_record')
        for t in ['AAAA','A','CNAME']:
            with self.assertRaises(ValueError): ff.change(zone+[dict(subname='vdoh',rectype=t,content='other')],'vdoh','main')
        with self.assertRaises(ValueError): ff.change(zone[1:],'vdoh','main')

    def test_acl(self):
        cfg='    default_backend local_https_backend\nbackend ff_vdoh_origin\n'
        changed=ff.route(cfg,'cafe-22')
        self.assertIn('req.ssl_sni -i cafe-22.food-flow.ru\n',changed)
        self.assertEqual(ff.route(changed,'cafe-22'),changed)
        self.assertTrue(changed.endswith(cfg))
