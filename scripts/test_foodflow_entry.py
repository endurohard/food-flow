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
    def test_only_after_prepare(self):
        from unittest.mock import patch
        import dispatch_entry as agent
        job = {'connection_server':'nuhov'}
        with patch.object(agent.subprocess,'check_output',return_value='failed') as call:
            self.assertEqual(agent.dispatch(job),'failed')
            self.assertEqual(call.call_count,1)
        with patch.object(agent.subprocess,'check_output',side_effect=['prepared','done']) as call:
            self.assertEqual(agent.dispatch(job),'done')
            self.assertEqual(call.call_args_list[1].args[0],agent.DNS)

    def test_remove_exact(self):
        from unittest.mock import patch
        zone = [dict(subname='*',rectype='A',content=ff.MAIN)]
        with patch.object(ff,'reg',side_effect=[{'rrs':zone+[dict(subname='vdoh',rectype='A',content=ff.EDGE)]},{},{'rrs':zone}]) as api:
            self.assertTrue(ff.sync_record('vdoh','main'))
            api.assert_any_call('remove_record',subdomain='vdoh',record_type='A',content=ff.EDGE)
